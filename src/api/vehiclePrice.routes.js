import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess,
    assertBranchManager
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();

// POST /api/vehicle-prices
router.post("/", async (req, res) => {
    try {
        const {
            company_id,
            model_id,
            colour,
            branch_id = null,
            ex_showroom,
            central_subsidy = 0,
            discount = 0,
            handling = 0,
            insurance = 0,
            rto = 0,
            hp = 0,
            compulsory_acc = 0,
            ew_tecpac = 0,
            effective_from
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

        // 2. Validate model ID
        if (
            !Number.isInteger(model_id) ||
            model_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid model_id is required"
            });
        }

        // 3. Validate colour
        if (
            typeof colour !== "string" ||
            !colour.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Vehicle colour is required"
            });
        }

        // 4. Normalize branch ID
        // NULL or empty means applicable to all branches
        const normalizedBranchId =
            branch_id === "" || branch_id === null
                ? null
                : branch_id;

        if (
            normalizedBranchId !== null &&
            (
                !Number.isInteger(normalizedBranchId) ||
                normalizedBranchId <= 0
            )
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid branch_id"
            });
        }

        // Only a branch manager may set prices, and only for their branch (company-wide for "all branches").
        // Checked before anything is read or written.
        if (!(await assertBranchManager(req, res, company_id, normalizedBranchId))) {
            return;
        }

        // 5. Validate ex-showroom price
        if (
            ex_showroom === undefined ||
            ex_showroom === null ||
            ex_showroom === ""
        ) {
            return res.status(400).json({
                success: false,
                message: "Ex-showroom price is required"
            });
        }

        // 6. Validate all price fields
        const priceFields = {
            ex_showroom,
            central_subsidy,
            discount,
            handling,
            insurance,
            rto,
            hp,
            compulsory_acc,
            ew_tecpac
        };

        for (const [field, value] of Object.entries(
            priceFields
        )) {
            if (
                typeof value !== "number" ||
                !Number.isFinite(value) ||
                value < 0
            ) {
                return res.status(400).json({
                    success: false,
                    message: `${field} must be a valid non-negative number`
                });
            }

            // Allow maximum two decimal places
            if (!/^\d+(\.\d{1,2})?$/.test(String(value))) {
                return res.status(400).json({
                    success: false,
                    message: `${field} must have maximum 2 decimal places`
                });
            }
        }

        // 7. Validate effective date
        if (!effective_from) {
            return res.status(400).json({
                success: false,
                message: "Effective date is required"
            });
        }

        if (
            typeof effective_from !== "string" ||
            !/^\d{4}-\d{2}-\d{2}$/.test(effective_from)
        ) {
            return res.status(400).json({
                success: false,
                message: "effective_from must be in YYYY-MM-DD format"
            });
        }

        const parsedDate = new Date(effective_from);

        if (
            Number.isNaN(parsedDate.getTime()) ||
            parsedDate.toISOString().slice(0, 10) !==
                effective_from
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid effective date"
            });
        }

        // 8. Check company existence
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

        // 9. Check vehicle model existence
        const modelResult = await pool.query(
            `SELECT id, name, is_active
             FROM app_test.vehicle_models
             WHERE id = $1
             AND company_id = $2`,
            [model_id, company_id]
        );

        if (modelResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Vehicle model not found for the selected company"
            });
        }

        // 10. Check whether model is active
        if (!modelResult.rows[0].is_active) {
            return res.status(400).json({
                success: false,
                message: "Selected vehicle model is inactive"
            });
        }

        // 11. Validate branch if provided
        if (normalizedBranchId !== null) {
            const branchResult = await pool.query(
                `SELECT id
                 FROM app_test.branches
                 WHERE id = $1
                 AND company_id = $2`,
                [normalizedBranchId, company_id]
            );

            if (branchResult.rows.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid branch for the selected company"
                });
            }
        }

        // Resolve authenticated application user
           const createdBy = await resolveUserId(req);

        if (!createdBy) {
              return res.status(401).json({
              success: false,
              message: "Unauthenticated user"
            });
        }

        // 13. Insert a NEW price record on every save
        const result = await pool.query(
            `INSERT INTO app_test.vehicle_prices (
                company_id,
                model_id,
                colour,
                branch_id,
                ex_showroom,
                central_subsidy,
                discount,
                handling,
                insurance,
                rto,
                hp,
                compulsory_acc,
                ew_tecpac,
                effective_from,
                created_by
            )
            VALUES (
                $1, $2, $3, $4, $5,
                $6, $7, $8, $9, $10,
                $11, $12, $13, $14, $15
            )
            RETURNING *`,
            [
                company_id,
                model_id,
                colour.trim(),
                normalizedBranchId,
                ex_showroom,
                central_subsidy,
                discount,
                handling,
                insurance,
                rto,
                hp,
                compulsory_acc,
                ew_tecpac,
                effective_from,
                createdBy
            ]
        );

        return res.status(201).json({
            success: true,
            message: "Vehicle price created successfully",
            data: result.rows[0]
        });

    } catch (error) {
        console.error("Vehicle Price API error:", error);

        // Foreign key constraint
        if (error.code === "23503") {
            return res.status(400).json({
                success: false,
                message: "Invalid company, model, branch or user reference"
            });
        }

        // Unique constraint
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Price record conflicts with an existing database constraint"
            });
        }

        // Numeric value out of range
        if (error.code === "22003") {
            return res.status(400).json({
                success: false,
                message: "Price exceeds the allowed numeric range"
            });
        }

        // Check constraint violation
        if (error.code === "23514") {
            return res.status(400).json({
                success: false,
                message: "Vehicle price violates database validation rules"
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to create vehicle price"
        });
    }
});



// GET /api/vehicle-prices?company_id=3
// GET /api/vehicle-prices?company_id=3&model_id=1

router.get("/", async (req, res) => {
    try {
        const company_id = Number(req.query.company_id);
        const { model_id } = req.query;

        // Validate company ID
        if (
            !Number.isSafeInteger(company_id) ||
            company_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // Check company access
        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // Base query
        let query = `
            SELECT
                vp.*,
                vm.name AS model_name
            FROM app_test.vehicle_prices vp
            JOIN app_test.vehicle_models vm
                ON vp.model_id = vm.id
                AND vp.company_id = vm.company_id
            WHERE vp.company_id = $1
        `;

        const values = [company_id];

        // Optional model filter
        if (model_id !== undefined) {
            const modelId = Number(model_id);

            if (
                !Number.isSafeInteger(modelId) ||
                modelId <= 0
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid model_id"
                });
            }

            values.push(modelId);
            query += ` AND vp.model_id = $2`;
        }

        query += `
            ORDER BY vp.effective_from DESC, vp.id DESC
        `;

        const result = await pool.query(query, values);

        return res.status(200).json({
            success: true,
            message: "Vehicle prices fetched successfully",
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error("GET Vehicle Prices API error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch vehicle prices"
        });
    }
});


export default router;