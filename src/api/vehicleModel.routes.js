import express from "express";
import pool from "../db/index.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();

// POST /api/vehicle-models

router.post("/", async (req, res) => {
    try {
        const {
            company_id,
            name,
            color,
            units_in_stock = 0,
            is_active = true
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

        // 2. Check company access
        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 3. Validate vehicle model name
        if (
            typeof name !== "string" ||
            !name.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Vehicle model name is required"
            });
        }

        // 4. Validate vehicle color
        if (
            typeof color !== "string" ||
            !color.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Vehicle color is required"
            });
        }

        // 5. Validate units in stock
        if (
            !Number.isInteger(units_in_stock) ||
            units_in_stock < 0 ||
            units_in_stock > 2147483647
        ) {
            return res.status(400).json({
                success: false,
                message: "units_in_stock must be a valid non-negative integer"
            });
        }

        // 6. Validate active status
        if (typeof is_active !== "boolean") {
            return res.status(400).json({
                success: false,
                message: "is_active must be a boolean"
            });
        }

        // 7. Check company existence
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

        // 8. Check duplicate vehicle model
        const existingModel = await pool.query(
            `SELECT id
             FROM app_test.vehicle_models
             WHERE company_id = $1
             AND LOWER(name) = LOWER($2)`,
            [company_id, name.trim()]
        );

        if (existingModel.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: "Vehicle model already exists"
            });
        }

        // 9. Insert vehicle model
        const result = await pool.query(
            `INSERT INTO app_test.vehicle_models (
                company_id,
                name,
                color,
                units_in_stock,
                is_active
            )
            VALUES ($1, $2, $3, $4, $5)
            RETURNING *`,
            [
                company_id,
                name.trim(),
                color.trim(),
                units_in_stock,
                is_active
            ]
        );

        // 10. Success response
        return res.status(201).json({
            success: true,
            message: "Vehicle model created successfully",
            data: result.rows[0]
        });

    } catch (error) {
        console.error("Vehicle Model API error:", error);

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Vehicle model already exists"
            });
        }

        if (error.code === "23503") {
            return res.status(400).json({
                success: false,
                message: "Invalid company reference"
            });
        }

        if (
            error.code === "23514" ||
            error.code === "22003"
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid vehicle model data"
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to create vehicle model"
        });
    }
});


// GET /api/vehicle-models?company_id=3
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
             FROM app_test.vehicle_models
             WHERE company_id = $1
             ORDER BY id DESC`,
            [company_id]
        );

        return res.status(200).json({
            success: true,
            message: "Vehicle models fetched successfully",
            count: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error("GET Vehicle Models API error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch vehicle models"
        });
    }
});


export default router;