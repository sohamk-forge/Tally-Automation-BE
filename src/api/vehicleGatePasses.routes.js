import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

import { withDeliveryRequiredDisplay, renderIssuedGatePass } from "../services/deliveryRequired.service.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

// Roles
// Issue: the accountant (the cashier is the same role) or admin.
// View and print: those two, the branch manager, and the booking's own salesman.
const ISSUE_ROLES = ["accountant", "admin"];
const VIEW_ROLES = ["accountant", "admin", "manager"];

const isValidId = (value) =>
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;

const fail = (status, message) => {
    const error = new Error(message);
    error.status = status;
    throw error;
};

// Authenticated user with access to the company
async function authorize(req, res, companyId) {

    if (!isValidId(companyId)) {
        fail(400, "Valid company_id is required");
    }

    const userId = await resolveUserId(req);

    if (!userId) {
        res.status(401).json({
            success: false,
            message: "Unauthenticated user"
        });
        return null;
    }

    if (!(await assertCompanyAccess(req, res, companyId))) {
        return null;
    }

    return userId;
}

const hasRole = async (db, userId, companyId, branchId, roles) => {

    const result = await db.query(`
        SELECT 1
        FROM ${DB_SCHEMA}.member_roles mr

        JOIN ${DB_SCHEMA}.roles r
            ON r.id = mr.role_id
            AND r.company_id = mr.company_id

        WHERE mr.user_id = $1
        AND mr.company_id = $2
        AND mr.revoked_at IS NULL
        AND r.is_active = true
        AND r.key = ANY($3::text[])

        AND (
            mr.branch_id IS NULL
            OR mr.branch_id = $4
        )

        LIMIT 1
    `, [userId, companyId, roles, branchId]);

    return result.rowCount > 0;
};

// Roles can see a pass, and the booking's salesman can see their own
const canView = async (db, userId, companyId, pass) => {

    if (await hasRole(db, userId, companyId, pass.branch_id, VIEW_ROLES)) {
        return true;
    }

    const own = await db.query(`
        SELECT 1
        FROM ${DB_SCHEMA}.bookings
        WHERE id = $1
        AND company_id = $2
        AND executive_user_id = $3
    `, [pass.booking_id, companyId, userId]);

    return own.rowCount > 0;
};

const handleError = (res, error, label, fallback) => {

    if (error.status) {
        return res.status(error.status).json({
            success: false,
            message: error.message
        });
    }

    console.error(`${label}:`, error);

    return res.status(500).json({
        success: false,
        message: fallback
    });
};

const PASS_SELECT = `
    SELECT
        gp.id,
        gp.company_id,
        gp.branch_id,
        gp.booking_id,
        gp.customer_id,
        gp.status,
        gp.gate_pass_no,
        gp.issued_at,
        gp.issued_by,
        gp.customer_name,
        gp.customer_address,
        gp.customer_mobile,
        gp.chassis_no,
        gp.vehicle_model,
        gp.source,
        gp.created_at,

        -- Shown in the queue before the pass is issued
        c.name AS booking_customer_name,
        vm.name AS booking_vehicle_model,
        b.colour AS booking_colour,
        b.chassis_no AS booking_chassis_no,
        b.owner_request_status,
        b.owner_remarks,
        b.stage AS booking_stage,
        b.delivery_required_at,
        b.delivered_at

    FROM ${DB_SCHEMA}.vehicle_gate_passes gp

    JOIN ${DB_SCHEMA}.bookings b
        ON b.id = gp.booking_id
        AND b.company_id = gp.company_id

    LEFT JOIN ${DB_SCHEMA}.customers c
        ON c.id = gp.customer_id
        AND c.company_id = gp.company_id

    LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
        ON vm.id = b.model_id
        AND vm.company_id = b.company_id
`;

// ========================================
// GET /api/vehicle-gate-passes
// Queue for the accountant. ?status=pending (default) or issued
// ========================================

router.get("/", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);
        const status = req.query.status || "pending";

        if (!["pending", "issued"].includes(status)) {
            fail(400, "status must be pending or issued");
        }

        const userId = await authorize(req, res, companyId);
        if (!userId) return;

        const result = await pool.query(`
            ${PASS_SELECT}

            WHERE gp.company_id = $1
            AND gp.status = $2

            AND EXISTS (
                SELECT 1
                FROM ${DB_SCHEMA}.member_roles mr

                JOIN ${DB_SCHEMA}.roles r
                    ON r.id = mr.role_id
                    AND r.company_id = mr.company_id

                WHERE mr.user_id = $3
                AND mr.company_id = gp.company_id
                AND mr.revoked_at IS NULL
                AND r.is_active = true
                AND r.key = ANY($4::text[])

                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = gp.branch_id
                )
            )

            ORDER BY gp.created_at DESC, gp.id DESC
        `, [companyId, status, userId, VIEW_ROLES]);

        return res.status(200).json({
            success: true,
            message: "Gate passes fetched successfully",
            total: result.rowCount,
            data: result.rows.map(withDeliveryRequiredDisplay)
        });

    } catch (error) {
        return handleError(
            res, error, "Gate pass list error",
            "Failed to fetch gate passes"
        );
    }
});

// ========================================
// GET /api/vehicle-gate-passes/by-booking/:booking_id
// The salesman finds the pass for their booking
// ========================================

router.get("/by-booking/:booking_id", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);
        const bookingId = Number(req.params.booking_id);

        if (!isValidId(bookingId)) {
            fail(400, "Valid booking_id is required");
        }

        const userId = await authorize(req, res, companyId);
        if (!userId) return;

        const result = await pool.query(`
            ${PASS_SELECT}

            WHERE gp.company_id = $1
            AND gp.booking_id = $2
        `, [companyId, bookingId]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Gate pass not found"
            });
        }

        const pass = result.rows[0];

        if (!(await canView(pool, userId, companyId, pass))) {
            return res.status(403).json({
                success: false,
                message: "You do not have access to this gate pass"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Gate pass fetched successfully",
            data: withDeliveryRequiredDisplay(pass)
        });

    } catch (error) {
        return handleError(
            res, error, "Gate pass by booking error",
            "Failed to fetch gate pass"
        );
    }
});

// ========================================
// GET /api/vehicle-gate-passes/:id
// ========================================

router.get("/:id", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);
        const id = Number(req.params.id);

        if (!isValidId(id)) {
            fail(400, "Valid gate pass id is required");
        }

        const userId = await authorize(req, res, companyId);
        if (!userId) return;

        const result = await pool.query(`
            ${PASS_SELECT}

            WHERE gp.company_id = $1
            AND gp.id = $2
        `, [companyId, id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Gate pass not found"
            });
        }

        const pass = result.rows[0];

        if (!(await canView(pool, userId, companyId, pass))) {
            return res.status(403).json({
                success: false,
                message: "You do not have access to this gate pass"
            });
        }

        // Print the same issued pass; no new voucher or gate-pass number is created.
        if (req.query.format === "html") {
            if (pass.status !== "issued") {
                fail(409, "Issue the gate pass before printing");
            }
            return res.status(200)
                .set("Cache-Control", "no-store")
                .type("html")
                .send(renderIssuedGatePass(pass));
        }

        return res.status(200).json({
            success: true,
            message: "Gate pass fetched successfully",
            data: withDeliveryRequiredDisplay(pass)
        });

    } catch (error) {
        return handleError(
            res, error, "Gate pass get error",
            "Failed to fetch gate pass"
        );
    }
});

// ========================================
// PATCH /api/vehicle-gate-passes/:id/issue
// Accountant issues the pass: number GP-<branch>-<FY>-<seq>
// ========================================

router.patch("/:id/issue", async (req, res) => {

    let client;

    try {

        const companyId = Number((req.body || {}).company_id);
        const id = Number(req.params.id);

        if (!isValidId(id)) {
            fail(400, "Valid gate pass id is required");
        }

        const userId = await authorize(req, res, companyId);
        if (!userId) return;

        client = await pool.connect();
        await client.query("BEGIN");

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.vehicle_gate_passes
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [id, companyId]);

        if (!found.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Gate pass not found"
            });
        }

        const pass = found.rows[0];

        if (!(await hasRole(
            client, userId, companyId, pass.branch_id, ISSUE_ROLES
        ))) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "Accountant access required to issue a gate pass"
            });
        }

        if (pass.status !== "pending") {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: "Gate pass is already issued"
            });
        }

        // Bike and customer details come from the booking
        const bookingResult = await client.query(`
            SELECT
                b.id,
                b.stage,
                b.allocation_status,
                b.allocation_approved_at,
                b.delivery_required_at,
                b.chassis_no,
                b.colour,
                c.name AS customer_name,
                c.address AS customer_address,
                c.mobile AS customer_mobile,
                vm.name AS model_name

            FROM ${DB_SCHEMA}.bookings b

            LEFT JOIN ${DB_SCHEMA}.customers c
                ON c.id = b.customer_id
                AND c.company_id = b.company_id

            LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
                ON vm.id = b.model_id
                AND vm.company_id = b.company_id

            WHERE b.id = $1
            AND b.company_id = $2
            FOR UPDATE OF b
        `, [pass.booking_id, companyId]);

        const booking = bookingResult.rows[0];

        if (!booking) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }
if (
    booking.stage !== "allocation_approved" ||
    booking.allocation_status !== "approved" ||
    !booking.allocation_approved_at ||
    !booking.chassis_no
) {
    await client.query("ROLLBACK");

    return res.status(409).json({
        success: false,
        message: "Final allocation approval is required before issuing the gate pass"
    });
}

        const branchResult = await client.query(`
            SELECT code
            FROM ${DB_SCHEMA}.branches
            WHERE id = $1
            AND company_id = $2
        `, [pass.branch_id, companyId]);

        if (!branchResult.rowCount) {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: "Branch not found"
            });
        }

        // Indian financial year (April to March), in IST.
        // Taking 3 months off the date makes April the first month of the year.
        const fyResult = await client.query(`
            SELECT EXTRACT(YEAR FROM
                (NOW() AT TIME ZONE 'Asia/Kolkata') - INTERVAL '3 months'
            )::integer AS fy_start
        `);

        const fyStart = fyResult.rows[0].fy_start;

        const sequence = await client.query(`
            INSERT INTO ${DB_SCHEMA}.number_sequences (
                company_id, branch_id, kind, year, last_number
            )
            VALUES ($1, $2, 'gate_pass', $3, 1)

            ON CONFLICT (company_id, branch_id, kind, year)
            DO UPDATE SET
                last_number = number_sequences.last_number + 1,
                updated_at = NOW()

            RETURNING last_number
        `, [companyId, pass.branch_id, fyStart]);

        const two = (n) => String(n % 100).padStart(2, "0");

        const gatePassNo =
            `GP-${branchResult.rows[0].code}-` +
            `${two(fyStart)}-${two(fyStart + 1)}-` +
            String(sequence.rows[0].last_number).padStart(5, "0");

        const modelText = [booking.model_name, booking.colour]
            .filter(Boolean)
            .join(" ");

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.vehicle_gate_passes

            SET status = 'issued',
                gate_pass_no = $1,
                issued_at = NOW(),
                issued_by = $2,
                customer_name = $3,
                customer_address = $4,
                customer_mobile = $5,
                chassis_no = $6,
                vehicle_model = $7,
                updated_at = NOW()

            WHERE id = $8
            AND company_id = $9

            RETURNING *
        `, [
            gatePassNo,
            userId,
            booking.customer_name,
            booking.customer_address,
            booking.customer_mobile,
            booking.chassis_no,
            modelText || null,
            id,
            companyId
        ]);

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id, booking_id, from_stage, to_stage, by_user, note
            )
            VALUES ($1, $2, $3, $3, $4, $5)
        `, [
            companyId,
            pass.booking_id,
            booking.stage,
            userId,
            JSON.stringify({
                action: "gate_pass_issued",
                gate_pass_id: id,
                gate_pass_no: gatePassNo
            })
        ]);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Gate pass issued successfully",
            data: withDeliveryRequiredDisplay({
                ...updated.rows[0],
                delivery_required_at: booking.delivery_required_at
            })
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Gate pass number conflict, please try again"
            });
        }

        return handleError(
            res, error, "Gate pass issue error",
            "Failed to issue gate pass"
        );

    } finally {

        if (client) {
            client.release();
        }
    }
});

export default router;
