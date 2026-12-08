import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

// ========================================
// COMMON HELPER FUNCTIONS
// ========================================

const isValidId = (value) =>
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;

const fail = (status, message) => {
    const error = new Error(message);
    error.status = status;
    throw error;
};

// Check authenticated user and company access
async function authorize(req, res, companyId) {

    if (!isValidId(companyId)) {
        fail(400, "Valid company_id is required");
    }

    const userId = await resolveUserId(req);

    if (!userId) {
        fail(401, "Unauthenticated");
    }

    const allowed = await assertCompanyAccess(
        req,
        res,
        companyId
    );

    if (res.headersSent) {
        return null;
    }

    if (!allowed) {
        fail(403, "Company access denied");
    }

    return userId;
}

// Check branch-level permissions
async function hasStockAccess(
    db,
    userId,
    companyId,
    branchId
) {
    const { rows } = await db.query(`
        SELECT 1
        FROM ${DB_SCHEMA}.member_roles mr

        JOIN ${DB_SCHEMA}.roles r
            ON r.id = mr.role_id
            AND r.company_id = mr.company_id

        WHERE mr.user_id = $1
        AND mr.company_id = $2
        AND mr.revoked_at IS NULL
        AND r.is_active = true
        AND r.key IN ('admin', 'manager')

        AND (
            mr.branch_id IS NULL
            OR mr.branch_id = $3
        )

        LIMIT 1
    `, [userId, companyId, branchId]);

    return rows.length > 0;
}

// Common error handler
function handleError(res, error) {

    console.error("Exchange bike API error:", error);

    if (res.headersSent) {
        return;
    }

    if (error.code === "23505") {
        return res.status(409).json({
            success: false,
            message: "Exchange bike already exists in stock"
        });
    }

    return res.status(error.status || 500).json({
        success: false,
        message: error.status
            ? error.message
            : "Internal server error"
    });
}

// ========================================
// API 1: GET APPROVED EXCHANGE BIKES
// ========================================

router.get("/approved", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);

        const userId = await authorize(
            req,
            res,
            companyId
        );

        if (!userId) return;

        const { rows } = await pool.query(`
            SELECT
                b.id AS booking_id,
                b.company_id,
                b.branch_id,
                b.customer_id,
                c.name AS customer_name,
                c.mobile AS customer_mobile,
                b.exchange_bike AS bike_name,
                b.exchange_reg_no AS registration_no,
                b.exchange_amount AS purchase_amount,
                b.exchange_status,
                b.broker_id,
                br.name AS broker_name,
                b.exchange_reviewed_at,
                b.stage

            FROM ${DB_SCHEMA}.bookings b

            LEFT JOIN ${DB_SCHEMA}.customers c
                ON c.id = b.customer_id
                AND c.company_id = b.company_id

            JOIN ${DB_SCHEMA}.brokers br
                ON br.id = b.broker_id
                AND br.company_id = b.company_id

            WHERE b.company_id = $1
            AND b.exchange = true
            AND b.exchange_status = 'approved'

            AND NOT EXISTS (
                SELECT 1
                FROM ${DB_SCHEMA}.exchange_bike_stock s
                WHERE s.company_id = b.company_id
                AND s.booking_id = b.id
            )

            AND EXISTS (
                SELECT 1
                FROM ${DB_SCHEMA}.member_roles mr

                JOIN ${DB_SCHEMA}.roles r
                    ON r.id = mr.role_id
                    AND r.company_id = mr.company_id

                WHERE mr.user_id = $2
                AND mr.company_id = b.company_id
                AND mr.revoked_at IS NULL
                AND r.is_active = true
                AND r.key IN ('admin', 'manager')

                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = b.branch_id
                )
            )

            ORDER BY b.id DESC

        `, [companyId, userId]);

        return res.status(200).json({
            success: true,
            message: "Approved exchange bikes fetched successfully",
            total: rows.length,
            data: rows
        });

    } catch (error) {

        return handleError(res, error);
    }
});

// ========================================
// API 2: POST ADD EXCHANGE BIKE TO STOCK
// ========================================

router.post("/stock", async (req, res) => {

    let client;
    let transactionStarted = false;

    try {

        const {
            company_id,
            booking_id,
            received,
            remarks
        } = req.body || {};

        // Validate company ID
        if (!isValidId(company_id)) {
            fail(400, "Valid company_id is required");
        }

        // Validate booking ID
        if (!isValidId(booking_id)) {
            fail(400, "Valid booking_id is required");
        }

        // Confirm physical receipt
        if (received !== true) {
            fail(
                400,
                "Physical bike receipt must be confirmed"
            );
        }

        // Validate remarks
        if (
            remarks != null &&
            typeof remarks !== "string"
        ) {
            fail(400, "Remarks must be a string");
        }

        // Check authorization
        const userId = await authorize(
            req,
            res,
            company_id
        );

        if (!userId) return;

        client = await pool.connect();

        await client.query("BEGIN");

        transactionStarted = true;

        // Fetch and lock approved booking
        const bookingResult = await client.query(`
            SELECT
                id,
                company_id,
                branch_id,
                exchange,
                exchange_bike,
                exchange_reg_no,
                exchange_amount,
                exchange_status,
                broker_id

            FROM ${DB_SCHEMA}.bookings

            WHERE id = $1
            AND company_id = $2

            FOR UPDATE

        `, [booking_id, company_id]);

        if (!bookingResult.rows.length) {
            fail(404, "Booking not found");
        }

        const booking = bookingResult.rows[0];

        // Check branch-level access
        const allowed = await hasStockAccess(
            client,
            userId,
            company_id,
            booking.branch_id
        );

        if (!allowed) {
            fail(
                403,
                "You are not authorized to add exchange stock"
            );
        }

        // Validate exchange booking
        if (!booking.exchange) {
            fail(
                400,
                "Booking does not contain an exchange bike"
            );
        }

        // Validate exchange approval
        if (booking.exchange_status !== "approved") {
            fail(400, "Exchange bike is not approved");
        }

        // Validate broker
        if (!booking.broker_id) {
            fail(400, "Broker is not assigned");
        }

        // Validate bike name
        if (!booking.exchange_bike?.trim()) {
            fail(400, "Exchange bike name is missing");
        }

        // Normalize registration number
        const registrationNo = String(
            booking.exchange_reg_no || ""
        )
            .replace(/[^a-zA-Z0-9]/g, "")
            .toUpperCase();

        if (!registrationNo) {
            fail(
                400,
                "Exchange registration number is missing"
            );
        }

        // Validate exchange amount
        if (
            !Number.isFinite(
                Number(booking.exchange_amount)
            ) ||
            Number(booking.exchange_amount) <= 0
        ) {
            fail(400, "Invalid exchange purchase amount");
        }

        // Validate active broker
        const brokerResult = await client.query(`
            SELECT id

            FROM ${DB_SCHEMA}.brokers

            WHERE id = $1
            AND company_id = $2
            AND is_active = true

            FOR SHARE

        `, [
            booking.broker_id,
            company_id
        ]);

        if (!brokerResult.rows.length) {
            fail(
                400,
                "Assigned broker is inactive or invalid"
            );
        }

        // Prevent duplicate booking stock entry
        const existingBooking = await client.query(`
            SELECT id

            FROM ${DB_SCHEMA}.exchange_bike_stock

            WHERE company_id = $1
            AND booking_id = $2

        `, [
            company_id,
            booking_id
        ]);

        if (existingBooking.rows.length) {
            fail(
                409,
                "Exchange booking already added to stock"
            );
        }

        // Prevent duplicate active registration
        const existingBike = await client.query(`
            SELECT id

            FROM ${DB_SCHEMA}.exchange_bike_stock

            WHERE company_id = $1

            AND UPPER(
                REGEXP_REPLACE(
                    registration_no,
                    '[^A-Za-z0-9]',
                    '',
                    'g'
                )
            ) = $2

            AND stock_status IN (
                'available',
                'sold'
            )

        `, [
            company_id,
            registrationNo
        ]);

        if (existingBike.rows.length) {
            fail(
                409,
                "Exchange bike with this registration number already exists in active stock"
            );
        }

        // Insert exchange bike into stock
        const result = await client.query(`
            INSERT INTO ${DB_SCHEMA}.exchange_bike_stock (
                company_id,
                branch_id,
                booking_id,
                broker_id,
                bike_name,
                registration_no,
                purchase_amount,
                received_at,
                stock_status,
                remarks,
                created_by
            )

            VALUES (
                $1,
                $2,
                $3,
                $4,
                $5,
                $6,
                $7,
                NOW(),
                'available',
                $8,
                $9
            )

            RETURNING *

        `, [
            company_id,
            booking.branch_id,
            booking_id,
            booking.broker_id,
            booking.exchange_bike.trim(),
            registrationNo,
            booking.exchange_amount,
            remarks?.trim() || null,
            userId
        ]);

        const stock = result.rows[0];

        // Maintain booking activity history
        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )

            SELECT
                company_id,
                id,
                stage,
                stage,
                $3,
                $4

            FROM ${DB_SCHEMA}.bookings

            WHERE company_id = $1
            AND id = $2

        `, [
            company_id,
            booking_id,
            userId,

            JSON.stringify({
                action: "exchange_stock_received",
                stock_id: stock.id,
                registration_no: registrationNo,
                purchase_amount: booking.exchange_amount
            })
        ]);

        // Commit transaction
        await client.query("COMMIT");

        transactionStarted = false;

        return res.status(201).json({
            success: true,
            message: "Exchange bike added to stock successfully",
            data: stock
        });

    } catch (error) {

        if (client && transactionStarted) {

            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                console.error(
                    "Exchange stock rollback error:",
                    rollbackError
                );
            }
        }

        return handleError(res, error);

    } finally {

        if (client) {
            client.release();
        }
    }
});

// ========================================
// COMMON STOCK DETAILS QUERY
// ========================================

const stockDetailsQuery = `
    SELECT
        s.*,
        br.name AS broker_name,
        br.mobile AS broker_mobile,
        c.name AS customer_name,
        c.mobile AS customer_mobile

    FROM ${DB_SCHEMA}.exchange_bike_stock s

    JOIN ${DB_SCHEMA}.brokers br
        ON br.id = s.broker_id
        AND br.company_id = s.company_id

    JOIN ${DB_SCHEMA}.bookings b
        ON b.id = s.booking_id
        AND b.company_id = s.company_id

    LEFT JOIN ${DB_SCHEMA}.customers c
        ON c.id = b.customer_id
        AND c.company_id = b.company_id
`;

// ========================================
// COMMON STOCK ACCESS QUERY
// ========================================

const stockAccessQuery = `
    AND EXISTS (
        SELECT 1

        FROM ${DB_SCHEMA}.member_roles mr

        JOIN ${DB_SCHEMA}.roles r
            ON r.id = mr.role_id
            AND r.company_id = mr.company_id

        WHERE mr.user_id = $2
        AND mr.company_id = s.company_id
        AND mr.revoked_at IS NULL
        AND r.is_active = true
        AND r.key IN ('admin', 'manager')

        AND (
            mr.branch_id IS NULL
            OR mr.branch_id = s.branch_id
        )
    )
`;

// ========================================
// API 3: GET ALL EXCHANGE STOCK
// ========================================

router.get("/stock", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);

        const userId = await authorize(
            req,
            res,
            companyId
        );

        if (!userId) return;

        const {
            stock_status,
            branch_id
        } = req.query;

        const params = [
            companyId,
            userId
        ];

        let query = `
            ${stockDetailsQuery}

            WHERE s.company_id = $1

            ${stockAccessQuery}
        `;

        // Filter by stock status
        if (stock_status !== undefined) {

            const validStatuses = [
                "available",
                "sold",
                "dispatched"
            ];

            if (!validStatuses.includes(stock_status)) {
                fail(400, "Invalid stock_status");
            }

            params.push(stock_status);

            query += `
                AND s.stock_status = $${params.length}
            `;
        }

        // Filter by branch
        if (branch_id !== undefined) {

            const branchId = Number(branch_id);

            if (!isValidId(branchId)) {
                fail(400, "Invalid branch_id");
            }

            params.push(branchId);

            query += `
                AND s.branch_id = $${params.length}
            `;
        }

        query += " ORDER BY s.id DESC";

        const { rows } = await pool.query(
            query,
            params
        );

        return res.status(200).json({
            success: true,
            message: "Exchange stock fetched successfully",
            total: rows.length,
            data: rows
        });

    } catch (error) {

        return handleError(res, error);
    }
});

// ========================================
// API 4: GET EXCHANGE STOCK BY ID
// ========================================

router.get("/stock/:id", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);

        const stockId = Number(req.params.id);

        if (!isValidId(stockId)) {
            fail(400, "Invalid stock ID");
        }

        const userId = await authorize(
            req,
            res,
            companyId
        );

        if (!userId) return;

        const { rows } = await pool.query(`
            ${stockDetailsQuery}

            WHERE s.company_id = $1

            ${stockAccessQuery}

            AND s.id = $3

        `, [
            companyId,
            userId,
            stockId
        ]);

        if (!rows.length) {
            fail(404, "Exchange stock not found");
        }

        return res.status(200).json({
            success: true,
            message: "Exchange stock details fetched successfully",
            data: rows[0]
        });

    } catch (error) {

        return handleError(res, error);
    }
});

export default router;