
import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

// ========================================
// Common validation functions
// ========================================

const isValidId = (value) =>
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;

const toPaise = (value) => {
    if (
        !["number", "string"].includes(typeof value) ||
        !/^\d{1,12}(\.\d{1,2})?$/.test(String(value))
    ) {
        return null;
    }

    const [whole, fraction = ""] =
        String(value).split(".");

    return Number(whole) * 100 +
        Number(fraction.padEnd(2, "0"));
};

const toAmount = (value) =>
    (value / 100).toFixed(2);

const fail = (status, message) => {
    const error = new Error(message);
    error.status = status;
    throw error;
};

// ========================================
// POST /api/receipts
// ========================================

router.post("/", async (req, res) => {

    let client;

    try {

        const {
            company_id,
            booking_id,
            amount,
            mode,
            narration,
            request_key
        } = req.body;

        // 1. Validate required IDs

        if (
            !isValidId(company_id) ||
            !isValidId(booking_id)
        ) {
            fail(400,
                "Valid company_id and booking_id are required"
            );
        }

        // 2. Validate payment amount

        const amountPaise = toPaise(amount);

        if (
            amountPaise === null ||
            amountPaise <= 0
        ) {
            fail(400, "Invalid payment amount");
        }

        // 3. Validate payment mode

        if (mode !== "cash") {
            fail(400,
                "Only confirmed cash payments are currently supported"
            );
        }

        // 4. Validate request key

        if (
            typeof request_key !== "string" ||
            !request_key.trim()
        ) {
            fail(400, "request_key is required");
        }

        if (
            narration != null &&
            typeof narration !== "string"
        ) {
            fail(400, "Invalid narration");
        }

        // 5. Authenticate user

        const userId = await resolveUserId(req);

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        // 6. Verify company access

        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 7. Start database transaction

        client = await pool.connect();

        await client.query("BEGIN");

        // 8. Fetch and lock booking

        const bookingResult = await client.query(
            `SELECT *
             FROM ${DB_SCHEMA}.bookings
             WHERE company_id = $1
             AND id = $2
             FOR UPDATE`,
            [company_id, booking_id]
        );

        if (bookingResult.rowCount === 0) {
            fail(404, "Booking not found");
        }

        const booking = bookingResult.rows[0];


// 9. Verify employee permission
// Admin and accountant can record payments

        const roleResult = await client.query(
            `SELECT 1
             FROM ${DB_SCHEMA}.member_roles mr
             JOIN ${DB_SCHEMA}.roles r
               ON r.id = mr.role_id
               AND r.company_id = mr.company_id
             WHERE mr.company_id = $1
             AND mr.user_id = $2
             AND mr.revoked_at IS NULL
             AND (
                 mr.branch_id IS NULL
                 OR mr.branch_id = $3
             )
             AND r.key IN ('admin', 'accountant')
             LIMIT 1`,
            [
                company_id,
                userId,
                booking.branch_id
            ]
        );

        if (roleResult.rowCount === 0) {
            fail(403,
                "You do not have permission to record payments"
            );
        }

        // 10. Check duplicate payment request

        const existingReceipt = await client.query(
            `SELECT *
             FROM ${DB_SCHEMA}.receipts
             WHERE company_id = $1
             AND request_key = $2`,
            [
                company_id,
                request_key.trim()
            ]
        );

        if (existingReceipt.rowCount > 0) {

            const receipt = existingReceipt.rows[0];

            if (
                Number(receipt.booking_id) !== booking_id ||
                toPaise(receipt.amount) !== amountPaise ||
                receipt.mode !== mode
            ) {
                fail(409,
                    "Request key is already used for another payment"
                );
            }

            await client.query("COMMIT");

            return res.status(200).json({
                success: true,
                message: "Receipt already exists",
                data: receipt
            });
        }

        // 11. Validate booking payment type

       // 11. Validate booking payment type

if (!["cash", "finance"].includes(booking.payment_type)) {
    fail(400, "Invalid booking payment type");
}

       // 12. Validate booking stage

const allowedPaymentStages = [
    "booked",
    "booking_paid",
    "payment_completed",
    "do_received",
    "allocated",
    "handover_scheduled"
];

if (
    booking.delivered_at ||
    booking.allocation_status === "delivered"
) {
    fail(409, "Vehicle is already delivered");
}

if (!allowedPaymentStages.includes(booking.stage)) {
    fail(409,
        "Booking is not eligible for payment"
    );
}

       
// 13. Calculate previously received payments

const paymentResult = await client.query(
    `SELECT
        COALESCE(
            SUM(amount) FILTER (
                WHERE status = 'posted'
            ), 0
        ) AS total_paid,

        COALESCE(
            SUM(amount) FILTER (
                WHERE status IN ('queued', 'processing')
            ), 0
        ) AS pending_amount

     FROM ${DB_SCHEMA}.receipts
     WHERE company_id = $1
     AND booking_id = $2`,
    [company_id, booking_id]
);

const totalPaid = toPaise(
    paymentResult.rows[0].total_paid
);

const pendingAmount = toPaise(
    paymentResult.rows[0].pending_amount
);

const totalAmount = toPaise(
    booking.total
);

const bookingAmount = toPaise(
    booking.booking_amount
);

if (
    totalPaid === null ||
    pendingAmount === null ||
    totalAmount === null ||
    bookingAmount === null ||
    bookingAmount > totalAmount
) {
    fail(409, "Invalid stored payment details");
}

const financedAmount =
    booking.payment_type === "finance"
        ? toPaise(booking.financed)
        : 0;

if (
    financedAmount === null ||
    financedAmount > totalAmount
) {
    fail(409, "Invalid financed amount");
}

const requiredPayment = Math.max(
    0,
    totalAmount - financedAmount
);

const remainingAmount = Math.max(
    0,
    requiredPayment - totalPaid
);

const availableAmount = Math.max(
    0,
    remainingAmount - pendingAmount
);

// 14. Prevent overpayment

if (remainingAmount === 0) {
    fail(409, "Booking payment is already completed");
}

if (amountPaise > availableAmount) {
    fail(
        400,
        `Payment exceeds available remaining amount of ${toAmount(availableAmount)}`
    );
}


        // 15. Generate receipt number

        const sequenceResult = await client.query(
            `INSERT INTO ${DB_SCHEMA}.number_sequences (
                company_id,
                branch_id,
                kind,
                year,
                last_number
             )
             VALUES (
                $1, $2, 'receipt',
                EXTRACT(YEAR FROM
                    NOW() AT TIME ZONE 'Asia/Kolkata'
                )::integer,
                1
             )
             ON CONFLICT (
                company_id,
                branch_id,
                kind,
                year
             )
             DO UPDATE SET
                last_number =
                    number_sequences.last_number + 1,
                updated_at = NOW()

             RETURNING year, last_number`,
            [
                company_id,
                booking.branch_id
            ]
        );

        const sequence = sequenceResult.rows[0];

        const receiptNo =
            `RCP-${sequence.year}-` +
            String(sequence.last_number)
                .padStart(5, "0");

        // 16. Insert receipt

        const receiptResult = await client.query(
            `INSERT INTO ${DB_SCHEMA}.receipts (
                company_id,
                branch_id,
                booking_id,
                customer_id,
                receipt_no,
                mode,
                amount,
                narration,
                status,
                request_key,
                created_by
             )
             VALUES (
                $1, $2, $3, $4,
                $5, $6, $7, $8,
                $9, $10, $11
             )
             RETURNING *`,
            [
                company_id,
                booking.branch_id,
                booking_id,
                booking.customer_id,
                receiptNo,
                mode,
                toAmount(amountPaise),
                narration?.trim() || null,
                "posted",
                request_key.trim(),
                userId
            ]
        );

        const receipt = receiptResult.rows[0];

      
// 17. Calculate updated payment

const updatedPaid = totalPaid + amountPaise;

const updatedRemaining = Math.max(
    0,
    requiredPayment - updatedPaid
);

const isBookingPaid =
    updatedPaid >= bookingAmount &&
    updatedPaid > 0;

const isFullyPaid =
    updatedRemaining === 0;

let currentStage = booking.stage;

let eventNote = null;

// 18. Update payment stage

const earlyPaymentStages = [
    "booked",
    "booking_paid",
    "payment_completed"
];

if (earlyPaymentStages.includes(booking.stage)) {

    if (isFullyPaid) {

        currentStage = "payment_completed";

    } else if (isBookingPaid) {

        currentStage = "booking_paid";
    }
}

// Preserve allocation and handover stages
// when receiving additional payments.

if (isFullyPaid && totalPaid < requiredPayment) {

    eventNote =
        booking.payment_type === "finance"
            ? "Finance down payment completed"
            : "Full cash payment received";

} else if (
    isBookingPaid &&
    totalPaid < bookingAmount
) {

    eventNote = "Booking amount received";

} else {

    eventNote = "Partial cash payment received";
}

// Update booking

await client.query(
    `UPDATE ${DB_SCHEMA}.bookings
     SET stage = $1,
         updated_at = NOW()
     WHERE company_id = $2
     AND id = $3`,
    [
        currentStage,
        company_id,
        booking_id
    ]
);

// 19. Record booking payment event

await client.query(
    `INSERT INTO ${DB_SCHEMA}.booking_events (
        company_id,
        booking_id,
        from_stage,
        to_stage,
        by_user,
        note
     )
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
        company_id,
        booking_id,
        booking.stage,
        currentStage,
        userId,
        `${eventNote}. Amount: ${toAmount(amountPaise)}`
    ]
);

// Calculate progress

// Calculate progress using booking milestone weights

const progressBookingResult = await client.query(`
    SELECT *
    FROM ${DB_SCHEMA}.bookings
    WHERE company_id = $1
      AND id = $2
`, [company_id, booking_id]);

const progressBooking = progressBookingResult.rows[0];

const progressGatePassResult = await client.query(`
    SELECT id, status, gate_pass_no, issued_at
    FROM ${DB_SCHEMA}.vehicle_gate_passes
    WHERE company_id = $1
      AND booking_id = $2
`, [company_id, booking_id]);

const progressGatePass =
    progressGatePassResult.rows[0] || null;

const progressAllocationStatus =
    progressBooking.allocation_status || "pending";

const progressIsAllocated = Boolean(
    progressBooking.chassis_no &&
    progressBooking.allocated_at &&
    ["allocated", "approved", "delivered"].includes(
        progressAllocationStatus
    )
);

const progressHandoverScheduled = Boolean(
    progressIsAllocated &&
    progressBooking.handover_scheduled_at
);

const progressAllocationApproved = Boolean(
    progressBooking.allocation_approved_at &&
    ["approved", "delivered"].includes(
        progressAllocationStatus
    )
);

const progressGatePassIssued = Boolean(
    progressGatePass &&
    progressGatePass.status === "issued" &&
    progressGatePass.gate_pass_no &&
    progressGatePass.issued_at
);

const progressIsDelivered = Boolean(
    progressBooking.stage === "delivered" &&
    progressBooking.delivered_at
);

const progressPaymentCompleted = isFullyPaid;

const progressPercentage =
    10 +
    (isBookingPaid ? 10 : 0) +
    (progressIsAllocated ? 20 : 0) +
    (progressHandoverScheduled ? 10 : 0) +
    (progressPaymentCompleted ? 10 : 0) +
    (progressAllocationApproved ? 15 : 0) +
    (progressGatePassIssued ? 15 : 0) +
    (progressIsDelivered ? 10 : 0);


const isOwnerApproved =
    booking.owner_request_status === "approved";

const isCashEligible =
    booking.payment_type === "cash" &&
    isBookingPaid;

const isFinanceEligible =
    booking.payment_type === "finance" &&
    updatedPaid >= requiredPayment;

const canAllocateVehicle =
    (isOwnerApproved ||
        isCashEligible ||
        isFinanceEligible) &&

    ["pending", "released"].includes(
        booking.allocation_status
    ) &&

    !booking.allocated_at &&
    !booking.delivered_at &&

    [
        "booked",
        "booking_paid",
        "payment_completed",
        "do_received"
    ].includes(currentStage) &&

    ["not_applicable", "approved"].includes(
        booking.exchange_status
    );

        // 20. Commit transaction

        await client.query("COMMIT");

        
return res.status(201).json({
    success: true,

    message: "Payment recorded successfully",

    data: {
        receipt,

        payment: {

            total_amount:
                toAmount(totalAmount),

            booking_amount:
                toAmount(bookingAmount),

            total_paid:
                toAmount(updatedPaid),

            pending_amount:
                toAmount(pendingAmount),

            remaining_amount:
                toAmount(updatedRemaining),

            booking_paid:
                isBookingPaid,

            payment_completed:
                isFullyPaid
        },

        progress: {

            current_stage:
                currentStage,

            progress_percentage:
                progressPercentage,

            allocation_status:
                booking.allocation_status,

            can_allocate_vehicle:
                canAllocateVehicle
        }
    }
});


    } catch (error) {

        if (client) {
            await client.query("ROLLBACK");
        }

        console.error("Receipt API error:", error);

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Duplicate receipt or request key"
            });
        }

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to record payment"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});


// ========================================
// GET /api/receipts/customer-payments
// ========================================

router.get("/customer-payments", async (req, res) => {
    try {
        const companyId = Number(req.query.company_id);

        const bookingId = req.query.booking_id !== undefined
            ? Number(req.query.booking_id)
            : null;

        // 1. Validate request parameters
        if (
            !isValidId(companyId) ||
            (bookingId !== null && !isValidId(bookingId))
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid company_id or booking_id"
            });
        }

        // 2. Resolve logged-in user
        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req, res, companyId
        ))) {
            return;
        }

        const params = [companyId, userId];

        // 4. Fetch customer payment details
        let query = `
            SELECT
                c.id AS customer_id,
                c.customer_code,
                c.name AS customer_name,
                b.id AS booking_id,
b.payment_type,
b.total AS total_amount,
b.financed AS financed_amount,

CASE
    WHEN b.payment_type = 'finance'
        THEN GREATEST(b.total - b.financed, 0)
    ELSE b.total
END AS required_customer_payment,

b.booking_amount,

b.stage,

b.allocation_status,

b.payment_due_at,

COALESCE(p.total_paid, 0)
    AS advance_amount,

COALESCE(p.total_paid, 0)
    AS total_paid,

GREATEST(
    CASE
        WHEN b.payment_type = 'finance'
            THEN GREATEST(b.total - b.financed, 0)
        ELSE b.total
    END - COALESCE(p.total_paid, 0),
    0
) AS remaining_amount,

(
    COALESCE(p.total_paid, 0) >= b.booking_amount
    AND COALESCE(p.total_paid, 0) > 0
) AS booking_paid,

(
    COALESCE(p.total_paid, 0) >=
        CASE
            WHEN b.payment_type = 'finance'
                THEN GREATEST(b.total - b.financed, 0)
            ELSE b.total
        END
) AS payment_completed

            FROM ${DB_SCHEMA}.bookings b

            JOIN ${DB_SCHEMA}.customers c
                ON c.id = b.customer_id
                AND c.company_id = b.company_id

            LEFT JOIN (
                SELECT
                    company_id,
                    booking_id,
                    SUM(amount) AS total_paid

                FROM ${DB_SCHEMA}.receipts

                WHERE status = 'posted'
                    AND company_id = $1

                GROUP BY company_id, booking_id

            ) p
                ON p.booking_id = b.id
                AND p.company_id = b.company_id

            WHERE b.company_id = $1
    AND b.payment_type IN ('cash', 'finance')

            AND EXISTS (
                SELECT 1
                FROM ${DB_SCHEMA}.member_roles mr

                JOIN ${DB_SCHEMA}.roles roles
                    ON roles.id = mr.role_id
                    AND roles.company_id = mr.company_id

                WHERE mr.company_id = b.company_id
                    AND mr.user_id = $2
                    AND mr.revoked_at IS NULL

                    AND (
                        mr.branch_id IS NULL
                        OR mr.branch_id = b.branch_id
                    )

                    AND roles.key IN (
                        'admin', 'accountant'
                    )
            )
        `;

        // 5. Optional booking filter
        if (bookingId !== null) {
            params.push(bookingId);

            query += ` AND b.id = $${params.length}`;
        }

        query += " ORDER BY b.id DESC";

        const result = await pool.query(query, params);

        // 6. Return response
        return res.status(200).json({
            success: true,
            message: "Customer payment details fetched successfully",
            count: result.rowCount,
            data: result.rows
        });

    } catch (error) {
        console.error(
            "GET Customer Payment API error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch customer payment details"
        });
    }
});

// ========================================
// GET /api/receipts
// GET /api/receipts/:receipt_id
// ========================================

async function fetchReceipts(req, res) {

    try {

        const companyId =
            Number(req.query.company_id);

        const receiptId = req.params.receipt_id
            ? Number(req.params.receipt_id)
            : null;

        const bookingId = req.query.booking_id
            ? Number(req.query.booking_id)
            : null;

        if (
            !isValidId(companyId) ||
            (receiptId !== null &&
                !isValidId(receiptId)) ||
            (bookingId !== null &&
                !isValidId(bookingId))
        ) {
            fail(400, "Invalid request parameters");
        }

        const userId = await resolveUserId(req);

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        if (!(await assertCompanyAccess(
            req, res, companyId
        ))) {
            return;
        }

        const params = [companyId, userId];

        let query = `
    SELECT
        r.*,
        c.customer_code,
        c.name AS customer_name,
        c.mobile,
        b.total AS total_amount,
        b.payment_type,
        b.colour,
        vm.name AS vehicle_model,

        CASE
            WHEN b.payment_type = 'finance'
                THEN GREATEST(0, b.total - b.financed)
            ELSE b.total
        END AS required_customer_payment,

        receipt_balance.paid_amount,

        GREATEST(
            0,
            CASE
                WHEN b.payment_type = 'finance'
                    THEN GREATEST(0, b.total - b.financed)
                ELSE b.total
            END - receipt_balance.paid_amount
        ) AS remaining_amount

            FROM ${DB_SCHEMA}.receipts r

            JOIN ${DB_SCHEMA}.customers c
              ON c.id = r.customer_id
              AND c.company_id = r.company_id

            JOIN ${DB_SCHEMA}.bookings b
              ON b.id = r.booking_id
              AND b.company_id = r.company_id

            JOIN ${DB_SCHEMA}.vehicle_models vm
              ON vm.id = b.model_id
              AND vm.company_id = b.company_id

              LEFT JOIN LATERAL (
    SELECT
        COALESCE(SUM(pr.amount), 0)::numeric(14,2)
            AS paid_amount
    FROM ${DB_SCHEMA}.receipts pr
    WHERE pr.company_id = r.company_id
      AND pr.booking_id = r.booking_id
      AND pr.status = 'posted'
      AND (pr.created_at, pr.id) <= (r.created_at, r.id)
) receipt_balance ON TRUE

            WHERE r.company_id = $1

            AND EXISTS (
                SELECT 1
                FROM ${DB_SCHEMA}.member_roles mr
                JOIN ${DB_SCHEMA}.roles roles
                  ON roles.id = mr.role_id
                  AND roles.company_id = mr.company_id
                WHERE mr.company_id = r.company_id
                AND mr.user_id = $2
                AND mr.revoked_at IS NULL
                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = r.branch_id
                )
                AND roles.key IN ('admin', 'accountant')
            )
        `;

        if (receiptId !== null) {
            params.push(receiptId);
            query += ` AND r.id = $${params.length}`;
        }

        if (bookingId !== null) {
            params.push(bookingId);
            query += ` AND r.booking_id = $${params.length}`;
        }

        // Branch-limited people see only their branches (set by the page check)
        if (Array.isArray(req.branchScope)) {
            params.push(req.branchScope);
            query += ` AND r.branch_id = ANY($${params.length}::int[])`;
        }

        query += " ORDER BY r.id DESC";

        const result = await pool.query(
            query,
            params
        );

        if (
            receiptId !== null &&
            result.rowCount === 0
        ) {
            fail(404, "Receipt not found");
        }

        return res.status(200).json({
            success: true,
            message: "Receipts fetched successfully",
            count: result.rowCount,
            data: receiptId !== null
                ? result.rows[0]
                : result.rows
        });

    } catch (error) {

        console.error("GET Receipt API error:", error);

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to fetch receipts"
        });
    }
}

// ========================================
// GET /api/receipts/accounts?company_id=
// The Tally cash and UPI accounts for the caller's branches (set by the IT Team).
// Receive payment uses these as the Account on each receipt.
// ========================================

router.get("/accounts", async (req, res) => {
    try {
        const companyId = Number(req.query.company_id);

        if (!isValidId(companyId)) {
            fail(400, "Valid company_id is required");
        }

        const userId = await resolveUserId(req);

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        // The page check sets req.branchScope for people limited to some branches;
        // company-wide people (and admins) get every active branch.
        const scope = Array.isArray(req.branchScope) ? req.branchScope : null;

        const { rows } = await pool.query(
            `SELECT b.id AS branch_id, b.name AS branch_name,
                    b.tally_cash_ledger AS cash_ledger,
                    b.tally_bank_ledger AS bank_ledger
               FROM ${DB_SCHEMA}.branches b
              WHERE b.company_id = $1
                AND b.is_active
                AND ($2::int[] IS NULL OR b.id = ANY($2::int[]))
              ORDER BY b.name`,
            [companyId, scope]
        );

        return res.json({ success: true, branches: rows });

    } catch (error) {
        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to fetch receipt accounts"
        });
    }
});

router.get("/", fetchReceipts);

router.get("/:receipt_id", fetchReceipts);

export default router;
