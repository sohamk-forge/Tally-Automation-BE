import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import { queueCustomerLedger } from "../services/customerLedger.service.js";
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
      address,
      aadhaar_last_four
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

    // Validate Aadhaar last four digits
if (
  aadhaar_last_four != null &&
  (
    typeof aadhaar_last_four !== "string" ||
    !/^[0-9]{4}$/.test(aadhaar_last_four)
  )
) {
  return res.status(400).json({
    success: false,
    message: "Aadhaar last four must contain exactly 4 digits"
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
          created_by,
          aadhaar_last_four
        )
       VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9, $10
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
        userId,
        aadhaar_last_four ?? null
      ]
    );

    await client.query("COMMIT");

    // 13. Create the customer's ledger in Tally under the branch's customer group.
    // Best effort: the customer is already saved, so a failure here does not undo it.
    let ledger = { status: "skipped", reason: "Branch has no customer group in Tally" };
    try {
      const { rows: [branchRow] } = await pool.query(
        `SELECT tally_customer_group FROM ${DB_SCHEMA}.branches WHERE id = $1 AND company_id = $2`,
        [branch_id, company_id]
      );
      if (branchRow?.tally_customer_group) {
        ledger = await queueCustomerLedger({
          companyId: company_id,
          userId,
          parentGroup: branchRow.tally_customer_group,
          customer: { name, mobile, address },
        });
      }
    } catch (ledgerErr) {
      console.error("[CUSTOMER ONBOARDING] Ledger queue failed:", ledgerErr.message);
      ledger = { status: "failed", reason: "Customer saved, but the Tally ledger could not be queued" };
    }

    // 14. Return success response
    return res.status(201).json({
      success: true,
      message: "Customer onboarded successfully",
      data: result.rows[0],
      ledger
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

        // Branch-limited people see only their branches (set by the page check)
        if (Array.isArray(req.branchScope)) {
            values.push(req.branchScope);
            query += ` AND branch_id = ANY($${values.length}::int[])`;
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


// GET /api/customers/:customer_id?company_id=4

router.get("/:customer_id", async (req, res) => {
    try {
        const customer_id = Number(req.params.customer_id);
        const company_id = Number(req.query.company_id);

        // 1. Validate customer_id and company_id
        if (
            !Number.isSafeInteger(customer_id) ||
            customer_id <= 0 ||
            !Number.isSafeInteger(company_id) ||
            company_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid customer_id and company_id are required"
            });
        }

        // 2. Check authenticated user
        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 3. Check company access
        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 4. Get customer personal details
        const customerResult = await pool.query(
            `
            SELECT
                id,
                company_id,
                branch_id,
                customer_code,
                name,
                mobile,
                dob,
                gender,
                address,
                created_at,
                updated_at
            FROM ${DB_SCHEMA}.customers
            WHERE id = $1
            AND company_id = $2
            `,
            [customer_id, company_id]
        );

        // 5. Check customer exists
        if (customerResult.rowCount === 0) {
            return res.status(404).json({
                success: false,
                message: "Customer not found"
            });
        }

        // 6. Get booking, vehicle and finance details
        const bookingResult = await pool.query(
            `
            SELECT
                b.id AS booking_id,
                b.branch_id,
                b.batch_no,
                b.model_id,
                vm.name AS vehicle_model,
                b.colour,
                b.payment_type,
                b.price_snapshot,
                b.accessories,
                b.total,
                b.booking_amount,
                b.advance,
                b.financed,
                b.tenure,
                b.rate,
               b.stage,
b.finance_scheme_id,
b.do_number,
b.do_received_at,
b.do_received_by,

COALESCE(
    NULLIF(TRIM(b.finance_snapshot->>'bank_name'), ''),
    fs.bank_name
) AS bank_name,

COALESCE(
    NULLIF(TRIM(b.finance_snapshot->>'scheme_name'), ''),
    fs.scheme_name
) AS scheme_name
               

            FROM ${DB_SCHEMA}.bookings b

            LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
                ON vm.id = b.model_id
                AND vm.company_id = b.company_id

            LEFT JOIN ${DB_SCHEMA}.finance_schemes fs
                ON fs.id = b.finance_scheme_id
                AND fs.company_id = b.company_id

            WHERE b.customer_id = $1
            AND b.company_id = $2

            ORDER BY b.id DESC
            `,
            [customer_id, company_id]
        );

        // 7. Format booking details
        const bookings = bookingResult.rows.map(row => ({
            booking_id: row.booking_id,
            branch_id: row.branch_id,
            batch_no: row.batch_no,
            stage: row.stage,

            vehicle: {
                model_id: row.model_id,
                model_name: row.vehicle_model,
                colour: row.colour
            },

            payment: {
                payment_type: row.payment_type,
                total: row.total,
                booking_amount: row.booking_amount,
                advance: row.advance,
                financed: row.financed
            },

            finance: row.payment_type === "finance"
    ? {
        finance_scheme_id: row.finance_scheme_id,
        bank_name: row.bank_name,
        scheme_name: row.scheme_name,
        tenure: row.tenure,
        rate: row.rate,
        do_number: row.do_number,
        do_received_at: row.do_received_at,
        do_received_by: row.do_received_by
    }
    : null,

            price_snapshot: row.price_snapshot,
            accessories: row.accessories || []
        }));

        // 8. Return complete customer details
        return res.status(200).json({
            success: true,
            message: "Customer details fetched successfully",
            data: {
                customer: customerResult.rows[0],
                total_bookings: bookings.length,
                bookings
            }
        });

    } catch (error) {
        console.error(
            "GET Customer Details API error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch customer details"
        });
    }
});


export default router;