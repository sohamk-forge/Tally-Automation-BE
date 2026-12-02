import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();

const DB_SCHEMA = "app_test";

// POST /api/accessories
router.post("/", async (req, res) => {
    try {
        const {
            company_id,
            name,
            brand_type = "company",
            rate = 0,
            is_active = true
        } = req.body || {};

        // 1. Validate company ID
        if (
            !Number.isSafeInteger(company_id) ||
            company_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // 2. Validate accessory name
        if (
            typeof name !== "string" ||
            !name.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Accessory name is required"
            });
        }

       // 3. Validate brand type
           if (
              brand_type != null &&
             typeof brand_type !== "string"
            ) {
                return res.status(400).json({
                success: false,
                message: "brand_type must be a string"
               });
            }

        // Default brand type is company
               const normalizedBrandType =
               brand_type?.trim().toLowerCase() || "company";

        // Allow only company and other
          if (!["company", "other"].includes(normalizedBrandType)) {
             return res.status(400).json({
             success: false,
             message: "brand_type must be either company or other"
            });
          }

        // 4. Validate accessory rate
        if (
            typeof rate !== "number" ||
            !Number.isFinite(rate) ||
            rate < 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Rate must be a valid non-negative number"
            });
        }

        // 5. Validate decimal precision
        if (!/^\d+(\.\d{1,2})?$/.test(String(rate))) {
            return res.status(400).json({
                success: false,
                message: "Rate must have maximum 2 decimal places"
            });
        }

        // 6. Validate active status
        if (typeof is_active !== "boolean") {
            return res.status(400).json({
                success: false,
                message: "is_active must be a boolean"
            });
        }

        // 7. Resolve authenticated user
        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 8. Check company access
        if (!(await assertCompanyAccess(
            req,
            res,
            company_id
        ))) {
            return;
        }

        // 9. Check whether company exists
        const companyResult = await pool.query(
            `SELECT id
             FROM ${DB_SCHEMA}.companies
             WHERE id = $1`,
            [company_id]
        );

        if (companyResult.rowCount === 0) {
            return res.status(404).json({
                success: false,
                message: "Company not found"
            });
        }

        // 10. Check duplicate accessory
        const existingAccessory = await pool.query(
            `SELECT id
             FROM ${DB_SCHEMA}.accessories
             WHERE company_id = $1
             AND LOWER(name) = LOWER($2)
             AND LOWER(brand_type) = LOWER($3)`,
            [
                company_id,
                name.trim(),
                normalizedBrandType
            ]
        );

        if (existingAccessory.rowCount > 0) {
            return res.status(409).json({
                success: false,
                message: "Accessory already exists"
            });
        }

        // 11. Insert accessory
        const result = await pool.query(
            `INSERT INTO ${DB_SCHEMA}.accessories (
                company_id,
                name,
                brand_type,
                rate,
                is_active
            )
            VALUES ($1, $2, $3, $4, $5)
            RETURNING *`,
            [
                company_id,
                name.trim(),
                normalizedBrandType,
                rate,
                is_active
            ]
        );

        // 12. Return success response
        return res.status(201).json({
            success: true,
            message: "Accessory created successfully",
            data: result.rows[0]
        });

    } catch (error) {
        console.error(
            "[ACCESSORIES API] Error:",
            error.code || error.name
        );

        // Duplicate constraint
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Accessory already exists"
            });
        }

        // Foreign key constraint
        if (error.code === "23503") {
            return res.status(400).json({
                success: false,
                message: "Invalid company reference"
            });
        }

        // Numeric value out of range
        if (error.code === "22003") {
            return res.status(400).json({
                success: false,
                message: "Rate exceeds the allowed numeric range"
            });
        }

        // Check constraint violation
        if (error.code === "23514") {
            return res.status(400).json({
                success: false,
                message: "Accessory violates database validation rules"
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to create accessory"
        });
    }
});



// GET /api/accessories?company_id=3
router.get("/", async (req, res) => {
    try {
        const company_id = Number(req.query.company_id);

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

        const result = await pool.query(
            `SELECT *
             FROM app_test.accessories
             WHERE company_id = $1
             ORDER BY id DESC`,
            [company_id]
        );

        return res.status(200).json({
            success: true,
            message: "Accessories fetched successfully",
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error("GET Accessories API error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch accessories"
        });
    }
});


export default router;