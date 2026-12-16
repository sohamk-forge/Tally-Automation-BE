import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
  assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();

const ROLES = ["advisor", "mechanic"];

// Validate positive integer IDs
function parseId(value) {
  if (
    !["number", "string"].includes(typeof value) ||
    !/^\d+$/.test(String(value))
  ) {
    return null;
  }

  const id = Number(value);

  return Number.isSafeInteger(id) &&
    id > 0 &&
    id <= 2147483647
    ? id
    : null;
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

// Common error handling
function handle(fn) {
  return async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (err) {
      if (!err.status) {
        console.error("[Employees]", err);
      }

      res.status(err.status || 500).json({
        success: false,
        message: err.status
          ? err.message
          : "Employee request failed"
      });
    }
  };
}

// Authenticate and authorize company admin
router.use(handle(async (req, res, next) => {

  const companyId = parseId(
    req.method === "PATCH"
      ? req.body?.company_id
      : req.query.company_id
  );

  if (!companyId) {
    fail(400, "Valid company_id is required");
  }

  if (!req.session) {
    fail(401, "User session required");
  }

  const userId = await resolveUserId(req);

  if (!userId) {
    fail(401, "Unauthenticated user");
  }

  if (!(await assertCompanyAccess(req, res, companyId))) {
    return;
  }

  const admin = await pool.query(`
    SELECT 1
    FROM app_test.member_roles mr

    JOIN app_test.roles r
      ON r.id = mr.role_id
      AND r.company_id = mr.company_id

    JOIN app_test.company_members cm
      ON cm.company_id = mr.company_id
      AND cm.user_id = mr.user_id

    WHERE mr.company_id = $1
      AND mr.user_id = $2
      AND mr.revoked_at IS NULL
      AND mr.branch_id IS NULL
      AND r.key = 'admin'
      AND r.is_active = true
      AND cm.is_it_team = false

    LIMIT 1

  `, [companyId, userId]);

  if (!admin.rowCount) {
    fail(403, "Company admin access required");
  }

  req.employeeCompanyId = companyId;

  next();
}));

// GET /api/employees
router.get("/", handle(async (req, res) => {

  const companyId = req.employeeCompanyId;

  const status = req.query.mapping_status ?? null;

  if (
    status !== null &&
    !["pending", "mapped"].includes(status)
  ) {
    fail(400, "mapping_status must be pending or mapped");
  }

  const limit = parseId(req.query.limit ?? 50);
  const page = parseId(req.query.page ?? 1);

  if (!limit || limit > 200 || !page) {
    fail(400, "Invalid page or limit (maximum 200)");
  }

  const params = [companyId, status];

  const count = await pool.query(`
    SELECT COUNT(*)::int AS total
    FROM app_test.employees
    WHERE company_id = $1
      AND (
        $2::text IS NULL OR mapping_status = $2
      )
  `, params);

  const { rows } = await pool.query(`
    SELECT
      e.*,
      b.name AS branch_name

    FROM app_test.employees e

    LEFT JOIN app_test.branches b
      ON b.company_id = e.company_id
      AND b.id = e.branch_id

    WHERE e.company_id = $1
      AND (
        $2::text IS NULL OR e.mapping_status = $2
      )

    ORDER BY e.id

    LIMIT $3 OFFSET $4

  `, [...params, limit, (page - 1) * limit]);

  res.json({
    success: true,
    total: count.rows[0].total,
    page,
    limit,
    data: rows
  });
}));

// GET /api/employees/:id
router.get("/:id", handle(async (req, res) => {

  const id = parseId(req.params.id);

  if (!id) {
    fail(400, "Valid employee ID is required");
  }

  const { rows } = await pool.query(`
    SELECT
      e.*,
      b.name AS branch_name

    FROM app_test.employees e

    LEFT JOIN app_test.branches b
      ON b.company_id = e.company_id
      AND b.id = e.branch_id

    WHERE e.company_id = $1
      AND e.id = $2

  `, [req.employeeCompanyId, id]);

  if (!rows.length) {
    fail(404, "Employee not found");
  }

  res.json({
    success: true,
    data: rows[0]
  });
}));

// PATCH /api/employees/:id/mapping
router.patch("/:id/mapping", handle(async (req, res) => {

  const companyId = req.employeeCompanyId;
  const employeeId = parseId(req.params.id);
  const branchId = parseId(req.body?.branch_id);
  const userId = parseId(req.body?.user_id);
  const role = req.body?.role;

  // Validate request
  if (!employeeId || !branchId || !userId) {
    fail(
      400,
      "Valid employee ID, branch_id and user_id are required"
    );
  }

  if (!ROLES.includes(role)) {
    fail(400, "Role must be advisor or mechanic");
  }

  const client = await pool.connect();

  try {

    await client.query("BEGIN");

    // Coordinate with existing attendance synchronization
    await client.query(`
      SELECT pg_advisory_xact_lock(8241, $1::integer)
    `, [companyId]);

    // Check employee
    const employee = await client.query(`
      SELECT id, is_active
      FROM app_test.employees
      WHERE company_id = $1
        AND id = $2
      FOR UPDATE
    `, [companyId, employeeId]);

    if (!employee.rowCount) {
      fail(404, "Employee not found");
    }

    if (!employee.rows[0].is_active) {
      fail(409, "Employee is inactive");
    }

    // Check branch
    const branch = await client.query(`
      SELECT id
      FROM app_test.branches
      WHERE company_id = $1
        AND id = $2
        AND is_active = true
      FOR SHARE
    `, [companyId, branchId]);

    if (!branch.rowCount) {
      fail(400, "Invalid or inactive company branch");
    }

    // Check user membership
    const member = await client.query(`
      SELECT user_id
      FROM app_test.company_members
      WHERE company_id = $1
        AND user_id = $2
        AND is_it_team = false
      FOR SHARE
    `, [companyId, userId]);

    if (!member.rowCount) {
      fail(
        400,
        "User must be a non-IT member of this company"
      );
    }

    // Prevent duplicate user mapping
    const duplicate = await client.query(`
      SELECT id
      FROM app_test.employees
      WHERE company_id = $1
        AND user_id = $2
        AND id <> $3
    `, [companyId, userId, employeeId]);

    if (duplicate.rowCount) {
      fail(
        409,
        "User is already linked to another employee"
      );
    }

    // Update employee mapping
    const { rows } = await client.query(`
      UPDATE app_test.employees
      SET
        branch_id = $1,
        user_id = $2,
        role = $3,
        mapping_status = 'mapped',
        updated_at = NOW()

      WHERE company_id = $4
        AND id = $5

      RETURNING *

    `, [
      branchId,
      userId,
      role,
      companyId,
      employeeId
    ]);

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "Employee mapped successfully",
      data: rows[0]
    });

  } catch (err) {

    await client.query("ROLLBACK");
    throw err;

  } finally {

    client.release();
  }
}));

export default router;