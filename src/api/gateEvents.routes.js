import express from "express";
import pool from "../db/index.js";

import {
    resolveUserId
} from "../utils/resolveUserId.js";

import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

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

        // Fetch registered vehicle and customer information
const vehicleResult = await client.query(`

    SELECT
        sv.id AS service_vehicle_id,
        c.id AS customer_id,
        vm.id AS model_id,

        CASE
            WHEN sv.customer_id IS NULL
                THEN sv.customer_name
            ELSE c.name
        END AS customer_name,

        CASE
            WHEN sv.model_id IS NULL
                THEN sv.vehicle_model_name
            ELSE vm.name
        END AS vehicle_model_name

    FROM ${DB_SCHEMA}.service_vehicles sv

    LEFT JOIN ${DB_SCHEMA}.customers c
        ON c.id = sv.customer_id
        AND c.company_id = sv.company_id
        AND c.branch_id = sv.branch_id

    LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
        ON vm.id = sv.model_id
        AND vm.company_id = sv.company_id

    WHERE sv.company_id = $1
        AND sv.branch_id = $2
        AND sv.plate = $3

    LIMIT 1
    FOR SHARE OF sv

`, [companyId, branchId, plate]);

const vehicle = vehicleResult.rows[0] || null;

// 8. Create service job card with vehicle details
const created = await client.query(`

    INSERT INTO ${DB_SCHEMA}.job_cards (
        company_id,
        branch_id,
        plate,
        status,
        service_vehicle_id,
        customer_id,
        model_id,
        customer_name,
        vehicle_model_name
    )

    VALUES (
        $1,
        $2,
        $3,
        'WAITING_ADVISOR',
        $4,
        $5,
        $6,
        $7,
        $8
    )

    RETURNING *

`, [
    companyId,
    branchId,
    plate,
    vehicle?.service_vehicle_id ?? null,
    vehicle?.customer_id ?? null,
    vehicle?.model_id ?? null,
    vehicle?.customer_name ?? null,
    vehicle?.vehicle_model_name ?? null
]);

const job = created.rows[0];

        // 9. Create job event history
        await client.query(`

            INSERT INTO ${DB_SCHEMA}.job_events (
                company_id,
                job_id,
                event_type,
                from_status,
                to_status,
                user_id,
                metadata
            )

            VALUES (
                $1,
                $2,
                'vehicle_entry',
                NULL,
                'WAITING_ADVISOR',
                $3,
                $4::jsonb
            )

        `, [
            companyId,
            job.id,
            userId,
            JSON.stringify({
    source: "manual",
    plate,
    vehicle_registered: vehicle !== null,
    service_vehicle_id: job.service_vehicle_id,
    customer_id: job.customer_id,
    model_id: job.model_id,
    customer_name: job.customer_name,
    vehicle_model_name: job.vehicle_model_name
})
        ]);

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