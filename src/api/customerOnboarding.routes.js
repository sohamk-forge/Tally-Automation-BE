import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
  assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();

const DB_SCHEMA = "app_test";

router.post("/onboarding", async (req, res) => {
  let client;

  try {
    const {
      company_id,
      branch_id,
      name,
      mobile,
      dob,
      gender,
      address
    } = req.body || {};

    // 1. Validate company ID and branch ID
    if (
      !Number.isSafeInteger(company_id) ||
      company_id <= 0 ||
      !Number.isSafeInteger(branch_id) ||
      branch_id <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid company_id and branch_id are required"
      });
    }

    // 2. Validate customer name
    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({
        success: false,
        message: "Customer name is required"
      });
    }

    // 3. Validate mobile number
    if (
      typeof mobile !== "string" ||
      !/^[0-9]{10}$/.test(mobile)
    ) {
      return res.status(400).json({
        success: false,
        message: "Mobile number must contain 10 digits"
      });
    }

    // 4. Validate optional fields
    if (
      [gender, address].some(
        value => value != null && typeof value !== "string"
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Gender and address must be strings"
      });
    }

   // Date of birth is mandatory
if (!dob) {
    return res.status(400).json({
        success: false,
        message: "Date of birth is required"
    });
}

// Validate date of birth
if (
    typeof dob !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(dob)
) {
    return res.status(400).json({
        success: false,
        message: "Enter a valid date of birth in YYYY-MM-DD format"
    });
}

const parsedDate = new Date(dob);

if (
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== dob ||
    parsedDate > new Date()
) {
    return res.status(400).json({
        success: false, 
        message: "Enter a valid date of birth in YYYY-MM-DD format"
    });
}

    // 6. Get authenticated user ID
    const userId = await resolveUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthenticated user"
      });
    }

    // 7. Check company access
    if (!(await assertCompanyAccess(req, res, company_id))) {
      return;
    }

    client = await pool.connect();

    await client.query("BEGIN");

    // 8. Check whether company exists
    const companyResult = await client.query(
      `SELECT id
       FROM ${DB_SCHEMA}.companies
       WHERE id = $1`,
      [company_id]
    );

    if (companyResult.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message: "Company not found"
      });
    }

    // 9. Check whether branch belongs to company
    const branchResult = await client.query(
      `SELECT id
       FROM ${DB_SCHEMA}.branches
       WHERE id = $1
       AND company_id = $2`,
      [branch_id, company_id]
    );

    if (branchResult.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(400).json({
        success: false,
        message: "Invalid branch for the selected company"
      });
    }

    // 10. Generate customer sequence number
    const year = Number(
      new Intl.DateTimeFormat("en-IN", {
        year: "numeric",
        timeZone: "Asia/Kolkata"
      }).format(new Date())
    );

    const sequenceResult = await client.query(
      `INSERT INTO ${DB_SCHEMA}.number_sequences AS ns
        (
          company_id,
          branch_id,
          kind,
          year,
          last_number
        )
       VALUES ($1, $2, 'customer', $3, 1)

       ON CONFLICT (company_id, branch_id, kind, year)

       DO UPDATE SET
         last_number = ns.last_number + 1,
         updated_at = NOW()

       RETURNING last_number`,
      [company_id, branch_id, year]
    );

    const sequenceNumber =
      sequenceResult.rows[0].last_number;

    // 11. Generate unique customer code
    const customerCode =
      `CUS-${branch_id}-${year}-${String(sequenceNumber).padStart(5, "0")}`;

    // 12. Insert customer details
    const result = await client.query(
      `INSERT INTO ${DB_SCHEMA}.customers
        (
          company_id,
          branch_id,
          customer_code,
          name,
          mobile,
          dob,
          gender,
          address,
          created_by
        )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9
       )
       RETURNING *`,
      [
        company_id,
        branch_id,
        customerCode,
        name.trim(),
        mobile,
        dob || null,
        gender?.trim() || null,
        address?.trim() || null,
        userId
      ]
    );

    await client.query("COMMIT");

    // 13. Return success response
    return res.status(201).json({
      success: true,
      message: "Customer onboarded successfully",
      data: result.rows[0]
    });

  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    console.error(
      "[CUSTOMER ONBOARDING] Error:",
      error.code || error.name
    );

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "Customer code already exists"
      });
    }

    if (error.code === "23503") {
      return res.status(400).json({
        success: false,
        message: "Invalid company, branch or user reference"
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to onboard customer"
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});



// GET /api/customers/onboarding?company_id=3
// GET /api/customers/onboarding?company_id=3&branch_id=1

router.get("/onboarding", async (req, res) => {
    try {
        const company_id = Number(req.query.company_id);
        const { branch_id } = req.query;

        // 1. Validate company_id
        if (
            !Number.isSafeInteger(company_id) ||
            company_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // 2. Check company access
        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 3. Base query
        let query = `
            SELECT *
            FROM app_test.customers
            WHERE company_id = $1
        `;

        const values = [company_id];

        // 4. Optional branch filter
        if (branch_id !== undefined) {
            const branchId = Number(branch_id);

            if (
                !Number.isSafeInteger(branchId) ||
                branchId <= 0
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid branch_id"
                });
            }

            values.push(branchId);
            query += ` AND branch_id = $2`;
        }

        // 5. Sort latest customers first
        query += ` ORDER BY id DESC`;

        // 6. Execute query
        const result = await pool.query(query, values);

        // 7. Return response
        return res.status(200).json({
            success: true,
            message: "Customers fetched successfully",
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error(
            "GET Customer Onboarding API error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch customers"
        });
    }
});


export default router;