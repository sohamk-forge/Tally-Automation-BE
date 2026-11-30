import express from "express";
import pool from "../db/index.js";

const router = express.Router();

// POST /api/vehicle-models
router.post("/", async (req, res) => {
    try {
        const {
            company_id,
            name,
            is_active = true
        } = req.body;

        // Validate company ID
        if (
            !Number.isInteger(company_id) ||
            company_id <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // Validate vehicle model name
        if (
            typeof name !== "string" ||
            !name.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Vehicle model name is required"
            });
        }

        // Validate active status
        if (typeof is_active !== "boolean") {
            return res.status(400).json({
                success: false,
                message: "is_active must be a boolean"
            });
        }

        // Check whether company exists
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

        // Check duplicate vehicle model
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

        // Insert vehicle model
        const result = await pool.query(
            `INSERT INTO app_test.vehicle_models (
                company_id,
                name,
                is_active
            )
            VALUES ($1, $2, $3)
            RETURNING *`,
            [
                company_id,
                name.trim(),
                is_active
            ]
        );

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

        return res.status(500).json({
            success: false,
            message: "Failed to create vehicle model"
        });
    }
});

export default router;