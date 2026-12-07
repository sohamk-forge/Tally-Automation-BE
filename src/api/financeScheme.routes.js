import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();

// Validate date
const isValidDate = (value) => {
    if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value)
    ) {
        return false;
    }

    const date = new Date(value);

    return (
        !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value
    );
};

// POST /api/finance-schemes
router.post("/", async (req, res) => {
    try {
        const {
            company_id,
            bank_name,
            scheme_name,
            interest_rate,
            max_tenure_months,
            processing_fee_pct = 0,
            start_date,
            end_date,
            do_number
        } = req.body;

        // 1. Validate company ID
        if (
            !Number.isInteger(company_id) ||
            company_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // 2. Validate bank name
        if (
            typeof bank_name !== "string" ||
            !bank_name.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Bank name is required"
            });
        }

        // 3. Validate scheme name
        if (
            typeof scheme_name !== "string" ||
            !scheme_name.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Scheme name is required"
            });
        }

        // Validate DO number
        if (
            typeof do_number !== "string" ||
            !do_number.trim()
        ) {
          return res.status(400).json({
         success: false,
         message: "DO number is required"
        });
      }

        // 4. Validate interest rate
        if (
            typeof interest_rate !== "number" ||
            !Number.isFinite(interest_rate) ||
            interest_rate < 0 ||
            interest_rate > 100
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Interest rate must be between 0 and 100"
            });
        }

        // Allow maximum 2 decimal places
        if (
            !/^\d+(\.\d{1,2})?$/.test(
                String(interest_rate)
            )
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Interest rate must have maximum 2 decimal places"
            });
        }

        // 5. Validate maximum tenure
        if (
            !Number.isInteger(max_tenure_months) ||
            max_tenure_months <= 0 ||
            max_tenure_months > 2147483647
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Maximum tenure must be a valid positive integer"
            });
        }

        // 6. Validate processing fee percentage
        if (
            typeof processing_fee_pct !== "number" ||
            !Number.isFinite(processing_fee_pct) ||
            processing_fee_pct < 0 ||
            processing_fee_pct > 100
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Processing fee must be between 0 and 100"
            });
        }

        if (
            !/^\d+(\.\d{1,2})?$/.test(
                String(processing_fee_pct)
            )
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Processing fee must have maximum 2 decimal places"
            });
        }

        // 7. Validate start date
        if (!isValidDate(start_date)) {
            return res.status(400).json({
                success: false,
                message:
                    "Valid start_date in YYYY-MM-DD format is required"
            });
        }

        // 8. Validate end date
        if (!isValidDate(end_date)) {
            return res.status(400).json({
                success: false,
                message:
                    "Valid end_date in YYYY-MM-DD format is required"
            });
        }

        // 9. Validate date range
        if (end_date < start_date) {
            return res.status(400).json({
                success: false,
                message:
                    "End date cannot be before start date"
            });
        }

        // 10. Resolve authenticated user
        const createdBy = await resolveUserId(req);

        if (!createdBy) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 11. Check company access
        if (
            !(await assertCompanyAccess(
                req,
                res,
                company_id
            ))
        ) {
            return;
        }

        // 12. Check company existence
        const companyResult = await pool.query(
            `SELECT id
             FROM app_test.companies
             WHERE id = $1`,
            [company_id]
        );

        if (companyResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Company not found"
            });
        }

        // 13. Insert finance scheme
const result = await pool.query(
    `INSERT INTO app_test.finance_schemes (
        company_id,
        bank_name,
        scheme_name,
        interest_rate,
        max_tenure_months,
        processing_fee_pct,
        start_date,
        end_date,
        created_by,
        do_number
    )
    VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10
    )
    RETURNING *`,
    [
        company_id,
        bank_name.trim(),
        scheme_name.trim(),
        interest_rate,
        max_tenure_months,
        processing_fee_pct,
        start_date,
        end_date,
        createdBy,
        do_number.trim()
    ]
);

        // 14. Return success response
        return res.status(201).json({
            success: true,
            message: "Finance scheme created successfully",
            data: result.rows[0]
        });

    } catch (error) {
        console.error(
            "Finance Scheme API error:",
            error
        );

        // Foreign key constraint
        if (error.code === "23503") {
            return res.status(400).json({
                success: false,
                message: "Invalid company or user reference"
            });
        }

        // Unique constraint
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Finance scheme conflicts with an existing record"
            });
        }

        // Numeric value out of range
        if (error.code === "22003") {
            return res.status(400).json({
                success: false,
                message: "Numeric value exceeds allowed range"
            });
        }

        // Check constraint
        if (error.code === "23514") {
            return res.status(400).json({
                success: false,
                message:
                    "Finance scheme violates database validation rules"
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to create finance scheme"
        });
    }
});



// GET /api/finance-schemes?company_id=3
router.get("/", async (req, res) => {
    try {
        const rawCompanyId = req.query.company_id;
        const company_id = Number(rawCompanyId);

        // Validate company ID
        if (
            typeof rawCompanyId !== "string" ||
            !/^\d+$/.test(rawCompanyId) ||
            !Number.isSafeInteger(company_id) ||
            company_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // Check company access
        if (
            !(await assertCompanyAccess(
                req,
                res,
                company_id
            ))
        ) {
            return;
        }

        // Fetch finance schemes
        const result = await pool.query(
            `SELECT *
             FROM app_test.finance_schemes
             WHERE company_id = $1
             ORDER BY created_at DESC, id DESC`,
            [company_id]
        );

        return res.status(200).json({
            success: true,
            message: "Finance schemes fetched successfully",
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error(
            "Get Finance Schemes API error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch finance schemes"
        });
    }
});


export default router;
