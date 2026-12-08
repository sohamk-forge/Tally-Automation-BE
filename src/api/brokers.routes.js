import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

const isValidId = (value) =>
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;

// Check company-level role
const hasRole = async (userId, companyId, roles) => {

    const result = await pool.query(`
        SELECT 1
        FROM ${DB_SCHEMA}.member_roles mr

        JOIN ${DB_SCHEMA}.roles r
            ON r.id = mr.role_id
            AND r.company_id = mr.company_id

        WHERE mr.user_id = $1
        AND mr.company_id = $2
        AND mr.revoked_at IS NULL
        AND mr.branch_id IS NULL
        AND r.is_active = true
        AND r.key = ANY($3::text[])

        LIMIT 1
    `, [userId, companyId, roles]);

    return result.rowCount > 0;
};


// ========================================
// POST /api/brokers
// ========================================

router.post("/", async (req, res) => {

    try {

        const {
            company_id,
            name,
            mobile,
            address
        } = req.body || {};

        // 1. Validate company_id
        if (!isValidId(company_id)) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // 2. Validate broker name
        if (
            typeof name !== "string" ||
            !name.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Broker name is required"
            });
        }

        // 3. Validate mobile number
        if (
            mobile != null &&
            (
                typeof mobile !== "string" ||
                !/^\d{10}$/.test(mobile)
            )
        ) {
            return res.status(400).json({
                success: false,
                message: "Mobile must contain 10 digits"
            });
        }

        // 4. Validate address
        if (
            address != null &&
            typeof address !== "string"
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid address"
            });
        }

        // 5. Resolve logged-in user
        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 6. Check company access
        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 7. Check role
        const allowed = await hasRole(
            userId,
            company_id,
            ["admin", "manager"]
        );

        if (!allowed) {
            return res.status(403).json({
                success: false,
                message: "Admin or manager access required"
            });
        }

        // 8. Check duplicate broker mobile
        if (mobile) {

            const existing = await pool.query(`
                SELECT id
                FROM ${DB_SCHEMA}.brokers
                WHERE company_id = $1
                AND mobile = $2
            `, [company_id, mobile]);

            if (existing.rowCount > 0) {
                return res.status(409).json({
                    success: false,
                    message: "Broker already exists"
                });
            }
        }

        // 9. Create broker
        const result = await pool.query(`
            INSERT INTO ${DB_SCHEMA}.brokers (
                company_id,
                name,
                mobile,
                address,
                created_by
            )

            VALUES ($1, $2, $3, $4, $5)

            RETURNING *
        `, [
            company_id,
            name.trim(),
            mobile || null,
            address?.trim() || null,
            userId
        ]);

        return res.status(201).json({
            success: true,
            message: "Broker created successfully",
            data: result.rows[0]
        });

    } catch (error) {

        console.error("Create broker error:", error);

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Broker already exists"
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to create broker"
        });
    }
});


// ========================================
// GET /api/brokers
// ========================================

router.get("/", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);

        if (!isValidId(companyId)) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        if (!(await assertCompanyAccess(
            req, res, companyId
        ))) {
            return;
        }

        const allowed = await hasRole(
            userId,
            companyId,
            ["admin", "manager"]
        );

        if (!allowed) {
            return res.status(403).json({
                success: false,
                message: "Admin or manager access required"
            });
        }

        const result = await pool.query(`
            SELECT
                id,
                company_id,
                name,
                mobile,
                address,
                is_active,
                created_by,
                created_at

            FROM ${DB_SCHEMA}.brokers

            WHERE company_id = $1
            AND is_active = true

            ORDER BY name ASC
        `, [companyId]);

        return res.status(200).json({
            success: true,
            message: "Brokers fetched successfully",
            total: result.rowCount,
            data: result.rows
        });

    } catch (error) {

        console.error("Get brokers error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch brokers"
        });
    }
});

export default router;