import express from "express";
import pool from "../db/index.js";

import { resolveUserId } from "../utils/resolveUserId.js";

import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

// Validate positive integer ID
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
    const error = new Error(message);
    error.status = status;
    throw error;
}

// Normalize registration number
function normalizePlate(value) {
    if (typeof value !== "string") {
        return null;
    }

    const plate = value
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, "");

    return /^[A-Z0-9]{4,20}$/.test(plate)
        ? plate
        : null;
}

function validName(value) {
    if (typeof value !== "string") {
        return null;
    }

    const name = value.trim();

    return name.length > 0 && name.length <= 200
        ? name
        : null;
}

// POST /api/service-vehicles
router.post("/", async (req, res) => {
    let client;

    try {
        const body = req.body || {};

        const companyId = parseId(body.company_id);
        const branchId = parseId(body.branch_id);
        const plate = normalizePlate(body.plate);

        const customerId = body.customer_id == null
            ? null
            : parseId(body.customer_id);

        const modelId = body.model_id == null
            ? null
            : parseId(body.model_id);

        let customerName = validName(body.customer_name);
        let vehicleModelName = validName(body.vehicle_model_name);

        // 1. Validate required fields
        if (!companyId || !branchId || !plate) {
            fail(
                400,
                "Valid company_id, branch_id and plate are required"
            );
        }

        if (body.customer_id != null && !customerId) {
            fail(400, "Invalid customer_id");
        }

        if (body.model_id != null && !modelId) {
            fail(400, "Invalid model_id");
        }

        if (!customerId && !customerName) {
            fail(
                400,
                "Customer ID or customer name is required"
            );
        }

        if (!modelId && !vehicleModelName) {
            fail(
                400,
                "Model ID or vehicle model name is required"
            );
        }

        // 2. Validate authenticated user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // 4. Validate active branch
        const branch = await client.query(
            `
            SELECT id, name
            FROM ${DB_SCHEMA}.branches
            WHERE company_id = $1
              AND id = $2
              AND is_active = true
            FOR SHARE
            `,
            [companyId, branchId]
        );

        if (!branch.rowCount) {
            fail(404, "Active branch not found");
        }

        // 5. Validate authorized role
        const access = await client.query(
            `
            SELECT 1
            FROM ${DB_SCHEMA}.member_roles mr

            JOIN ${DB_SCHEMA}.roles r
                ON r.id = mr.role_id
                AND r.company_id = mr.company_id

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
            FOR SHARE OF mr, r, cm
            `,
            [companyId, userId, branchId]
        );

        if (!access.rowCount) {
            fail(
                403,
                "Manager or admin access required to register service vehicle"
            );
        }

        // 6. Fetch existing customer if customer_id provided
        if (customerId !== null) {

            const customer = await client.query(
                `
                SELECT id, name
                FROM ${DB_SCHEMA}.customers
                WHERE id = $1
                  AND company_id = $2
                  AND branch_id = $3
                FOR SHARE
                `,
                [customerId, companyId, branchId]
            );

            if (!customer.rowCount) {
                fail(
                    404,
                    "Customer not found in this company and branch"
                );
            }

            customerName = customer.rows[0].name;
        }

        // 7. Fetch existing model if model_id provided
        if (modelId !== null) {

            const model = await client.query(
                `
                SELECT id, name
                FROM ${DB_SCHEMA}.vehicle_models
                WHERE id = $1
                  AND company_id = $2
                  AND is_active = true
                FOR SHARE
                `,
                [modelId, companyId]
            );

            if (!model.rowCount) {
                fail(
                    404,
                    "Active vehicle model not found"
                );
            }

            vehicleModelName = model.rows[0].name;
        }

        // 8. Register service vehicle
        const result = await client.query(
            `
            INSERT INTO ${DB_SCHEMA}.service_vehicles (
                company_id,
                branch_id,
                plate,
                customer_id,
                model_id,
                customer_name,
                vehicle_model_name
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7)

            ON CONFLICT (
                company_id,
                branch_id,
                plate
            )
            DO NOTHING

            RETURNING *
            `,
            [
                companyId,
                branchId,
                plate,
                customerId,
                modelId,
                customerName,
                vehicleModelName
            ]
        );

        // 9. Reject duplicate vehicle registration
        if (!result.rowCount) {
            fail(
                409,
                "Vehicle is already registered in this branch"
            );
        }

        await client.query("COMMIT");

        return res.status(201).json({
            success: true,
            message: "Service vehicle registered successfully",
            data: {
                ...result.rows[0],
                branch_name: branch.rows[0].name
            }
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.status || 500;

        if (status >= 500) {
            console.error("Service vehicle registration error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to register service vehicle"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

export default router;