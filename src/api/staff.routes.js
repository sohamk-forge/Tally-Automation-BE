import express from "express";
import pool from "../db/index.js";

import {
  resolveUserId
} from "../utils/resolveUserId.js";

import {
  assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

import {
  getAttendanceFreshness
} from "../services/attendanceFreshness.service.js";

const router = express.Router();

// Validate ID
function parseId(value) {

  if (
    !["string", "number"].includes(typeof value) ||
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

// GET /api/staff/present
router.get("/present", async (req, res) => {

  let client;

  try {

    const companyId = parseId(req.query.company_id);
    const branchId = parseId(req.query.branch_id);
    const role = req.query.role;

    // 1. Validate company and branch
    if (!companyId || !branchId) {
      return res.status(400).json({
        success: false,
        message:
          "Valid company_id and branch_id are required"
      });
    }

    // 2. Validate role
    if (!["advisor", "mechanic"].includes(role)) {
      return res.status(400).json({
        success: false,
        message: "Role must be advisor or mechanic"
      });
    }

    // 3. Validate authenticated user
    const userId = req.session
      ? await resolveUserId(req)
      : null;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthenticated user"
      });
    }

    // 4. Validate company access
    if (!(await assertCompanyAccess(
      req,
      res,
      companyId
    ))) {
      return;
    }

    client = await pool.connect();

    await client.query(`
      BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY
    `);

    // 5. Validate manager or admin access
    const access = await client.query(`

      SELECT 1

      FROM app_test.member_roles mr

      JOIN app_test.roles r
        ON r.company_id = mr.company_id
        AND r.id = mr.role_id

      JOIN app_test.company_members cm
        ON cm.company_id = mr.company_id
        AND cm.user_id = mr.user_id

      WHERE mr.company_id = $1
        AND mr.user_id = $2
        AND mr.revoked_at IS NULL
        AND r.is_active = true
        AND cm.is_it_team = false
        AND r.key IN ('admin', 'manager')

        AND (
          mr.branch_id IS NULL
          OR mr.branch_id = $3
        )

      LIMIT 1

    `, [companyId, userId, branchId]);

    if (!access.rowCount) {

      await client.query("ROLLBACK");

      return res.status(403).json({
        success: false,
        message:
          "Manager or admin access required for this branch"
      });
    }

    // 6. Validate branch and get today's date
    const branch = await client.query(`

      SELECT
        id,
        name,
        (
          (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        )::text AS attendance_date

      FROM app_test.branches

      WHERE company_id = $1
        AND id = $2
        AND is_active = true

    `, [companyId, branchId]);

    if (!branch.rowCount) {

      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Active company branch not found"
      });
    }

    const attendanceDate =
      branch.rows[0].attendance_date;

    // 7. Check attendance freshness
    const freshness = await getAttendanceFreshness({
      pool: client,
      companyId
    });

    // 8. Fetch present employees
    const { rows } = await client.query(`

      SELECT
        e.id AS employee_id,
        e.user_id,
        e.device_code,
        e.name,
        e.role,
        e.branch_id,

        a.attendance_date::text,
        a.first_in_at,
        a.last_out_at,
        a.last_punch_at,
        a.attendance_status,
        a.is_present,
        a.source,
        a.is_manual_override,

        CASE
    WHEN e.role = 'advisor' THEN (

        SELECT COUNT(*)::integer

        FROM app_test.job_cards jc

        WHERE jc.company_id = e.company_id
            AND jc.branch_id = e.branch_id
            AND jc.advisor_id = e.id
            AND jc.status IN (
                'INSPECTION',
                'QUOTE_SENT'
            )

    )

    WHEN e.role = 'mechanic' THEN (

        SELECT COUNT(*)::integer

        FROM app_test.job_cards jc

        WHERE jc.company_id = e.company_id
            AND jc.branch_id = e.branch_id
            AND jc.mechanic_id = e.id
            AND jc.status = 'ON_BAY'

    )

    ELSE 0

END AS open_job_count

      FROM app_test.employees e

      JOIN app_test.employee_attendance a
        ON a.company_id = e.company_id
        AND a.employee_id = e.id

      JOIN app_test.company_members cm
        ON cm.company_id = e.company_id
        AND cm.user_id = e.user_id

      WHERE e.company_id = $1
        AND e.branch_id = $2
        AND e.role = $3
        AND e.is_active = true
        AND e.mapping_status = 'mapped'
        AND cm.is_it_team = false

        AND a.attendance_date = $4::date
        AND a.attendance_status = 'present'
        AND a.is_present = true

        AND (
          $5::boolean
          OR a.is_manual_override = true
        )

      ORDER BY e.name, e.id

    `, [
      companyId,
      branchId,
      role,
      attendanceDate,
      freshness.is_fresh
    ]);

    await client.query("COMMIT");

    // 9. Return response
    return res.json({

      success: true,

      message: freshness.is_fresh
        ? "Present staff fetched successfully"
        : "Attendance feed delayed. Showing manually confirmed present staff only.",

      company_id: companyId,
      branch_id: branchId,
      branch_name: branch.rows[0].name,
      role,
      attendance_date: attendanceDate,

      attendance_freshness: {

        is_fresh: freshness.is_fresh,

        status: freshness.freshness_status,

        last_synced_at:
          freshness.last_synced_at ?? null,

        minutes_since_last_sync:
          freshness.minutes_since_last_sync ?? null,

        reason: freshness.reason ?? null

      },

      open_job_count_available: true,

      total: rows.length,
      data: rows

    });

  } catch (err) {

    if (client) {
      try {
        await client.query("ROLLBACK");
      } catch {}
    }

    console.error("[Present Staff]", err);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch present staff"
    });

  } finally {

    client?.release();

  }
});

export default router;