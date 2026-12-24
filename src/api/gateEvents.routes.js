import express from "express";
import pool from "../db/index.js";

import {
    resolveUserId
} from "../utils/resolveUserId.js";

import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

import {
    createServiceJobEntry
} from "../services/serviceJobEntry.service.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

// Validate integer IDs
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

function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

// POST /api/gate-events
router.post("/", async (req, res) => {

    let client;

    try {

        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);
        const rawPlate = req.body?.plate;

        // 1. Validate company and branch IDs
        if (!companyId || !branchId) {
            fail(400, "Valid company_id and branch_id are required");
        }

        // 2. Validate gate event direction
        if (req.body?.direction !== "entry") {
            fail(400, "direction must be entry");
        }

        // 3. Validate vehicle number
        if (
            typeof rawPlate !== "string" ||
            rawPlate.length > 64
        ) {
            fail(400, "Valid vehicle registration number is required");
        }

        const plate = rawPlate.trim()
            .replace(/[\s-]+/g, "")
            .toUpperCase();

        if (!/^[A-Z0-9]{4,20}$/.test(plate)) {
            fail(400, "Invalid vehicle registration number");
        }

        // 4. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        // 5. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // 6. Validate manager or admin access
        const access = await client.query(`

            SELECT 1

            FROM ${DB_SCHEMA}.member_roles mr

            JOIN ${DB_SCHEMA}.roles r
                ON r.company_id = mr.company_id
                AND r.id = mr.role_id

            JOIN ${DB_SCHEMA}.company_members cm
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
            fail(
                403,
                "Manager or admin access required for this branch"
            );
        }

        // 7. Validate active branch
        const branch = await client.query(`

            SELECT id

            FROM ${DB_SCHEMA}.branches

            WHERE company_id = $1
                AND id = $2
                AND is_active = true

            FOR SHARE

        `, [companyId, branchId]);

        if (!branch.rowCount) {
            fail(404, "Active company branch not found");
        }

      const job = await createServiceJobEntry(client, {
    companyId,
    branchId,
    plate,
    userId,
    source: "manual"
});
        // 10. Commit transaction
        await client.query("COMMIT");

        return res.status(201).json({
            success: true,
            message: "Vehicle entered and job card created successfully",
            data: job
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        // Prevent duplicate open job cards
        if (
            error.code === "23505" &&
            error.constraint === "job_cards_open_plate_uq"
        ) {
            return res.status(409).json({
                success: false,
                message: "An open job card already exists for this vehicle"
            });
        }

        if (!error.status) {
            console.error("[Vehicle Entry]", error);
        }

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to create job card"
        });

    } finally {

        client?.release();

    }
});

export default router;