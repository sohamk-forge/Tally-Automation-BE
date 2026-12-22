import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

import {
    parseDeliveryRequiredAt,
    assertDeliveryRequiredEditable
} from "../services/deliveryRequired.service.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

// Validate positive integer
const isValidId = (value) =>
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2147483647;

// Convert amount into paise
const toPaise = (value) => {
    if (
        !["number", "string"].includes(typeof value) ||
        !/^\d{1,12}(\.\d{1,2})?$/.test(String(value))
    ) {
        const error = new Error("Invalid monetary amount");
        error.status = 400;
        throw error;
    }

    const [whole, fraction = ""] = String(value).split(".");

    return (
        Number(whole) * 100 +
        Number(fraction.padEnd(2, "0"))
    );
};

const toAmount = (paise) => (paise / 100).toFixed(2);

const badRequest = (message) => {
    const error = new Error(message);
    error.status = 400;
    throw error;
};


const hasExchangeRole = async (
    db,
    userId,
    companyId,
    branchId,
    roles
) => {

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
    `, [
        userId,
        companyId,
        roles,
        branchId
    ]);

    return result.rowCount > 0;
};

// ========================================
// POST /api/bookings
// ========================================

router.post("/", async (req, res) => {
    let client;

    try {
        const {
            company_id,
            branch_id,
            customer_id,
            model_id,
            colour,
            accessory_ids = [],
            include_ew_tecpac = false,
            booking_amount,
            payment_type,
            finance_scheme_id,
            bank_name,
            advance = 0,
            financed = 0,
            tenure,
            rate,
            fame_status,
            fame_ref,
            fame_remarks,
            engine_no,
            battery_no,
            batch_no,
            key_no,
            chassis_no,
            exchange,
            exchange_bike,
            exchange_reg_no,
            exchange_noc,
            exchange_rc_book,
            exchange_amount
        } = req.body || {};

        // 1. Validate required IDs
        if (
            ![
                company_id,
                branch_id,
                customer_id,
                model_id
            ].every(isValidId)
        ) {
            badRequest(
                "Valid company_id, branch_id, customer_id and model_id are required"
            );
        }

        // 2. Validate vehicle colour
        if (
            typeof colour !== "string" ||
            !colour.trim()
        ) {
            badRequest("Vehicle colour is required");
        }

        // 3. Validate payment type
        if (!["cash", "finance"].includes(payment_type)) {
            badRequest(
                "payment_type must be cash or finance"
            );
        }

        // 4. Validate accessory IDs
        if (
            !Array.isArray(accessory_ids) ||
            !accessory_ids.every(isValidId) ||
            new Set(accessory_ids).size !== accessory_ids.length
        ) {
            badRequest(
                "accessory_ids must contain unique valid IDs"
            );
        }

        // 5. Validate extended warranty selection
        if (typeof include_ew_tecpac !== "boolean") {
            badRequest(
                "include_ew_tecpac must be a boolean"
            );
        }

        // 6. Validate optional text fields
        const optionalFields = {
            bank_name,
            fame_status,
            fame_ref,
            fame_remarks,
            engine_no,
            battery_no,
            batch_no,
            key_no,
            chassis_no
        };

        for (const [field, value] of Object.entries(
            optionalFields
        )) {
            if (
                value != null &&
                typeof value !== "string"
            ) {
                badRequest(`${field} must be a string`);
            }
        }

        // 7. Validate FAME status
        if (
            fame_status != null &&
            !["yes", "no"].includes(fame_status)
        ) {
            badRequest(
                "fame_status must be yes or no"
            );
        }

        // Validate exchange selection and conditional details
        if (typeof exchange !== "boolean") {
            badRequest("exchange is required and must be a boolean");
        }

        let exchangePaise = null;
        if (exchange) {
            if (typeof exchange_bike !== "string" || !exchange_bike.trim()) {
                badRequest("exchange_bike is required");
            }
            if (typeof exchange_reg_no !== "string" || !exchange_reg_no.trim()) {
                badRequest("exchange_reg_no is required");
            }
            if (typeof exchange_noc !== "boolean") {
                badRequest("exchange_noc is required and must be a boolean");
            }
            if (typeof exchange_rc_book !== "boolean") {
                badRequest("exchange_rc_book is required and must be a boolean");
            }
            if (exchange_amount == null) {
                badRequest("exchange_amount is required");
            }
            exchangePaise = toPaise(exchange_amount);
            if (exchangePaise <= 0) {
                badRequest("exchange_amount must be greater than zero");
            }
        }

        // 8. Validate monetary amounts
        const bookingPaise = toPaise(booking_amount);
        const advancePaise = toPaise(advance);
        const financedPaise = toPaise(financed);

        if (bookingPaise <= 0) {
            badRequest(
                "Booking amount must be greater than zero"
            );
        }

        // 9. Resolve authenticated user
        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 10. Check company access
        if (!(await assertCompanyAccess(
            req,
            res,
            company_id
        ))) {
            return;
        }

        // Start database transaction
        client = await pool.connect();

        await client.query("BEGIN");

        // 11. Validate branch
        const branchResult = await client.query(
            `SELECT id
             FROM ${DB_SCHEMA}.branches
             WHERE company_id = $1
             AND id = $2`,
            [company_id, branch_id]
        );

        if (!branchResult.rowCount) {
            badRequest("Invalid branch");
        }

        // 12. Validate customer
        const customerResult = await client.query(
            `SELECT id, name
             FROM ${DB_SCHEMA}.customers
             WHERE company_id = $1
             AND id = $2
             AND branch_id = $3`,
            [
                company_id,
                customer_id,
                branch_id
            ]
        );

        if (!customerResult.rowCount) {
            badRequest(
                "Customer not found in selected company and branch"
            );
        }

        // 13. Validate vehicle model
        const modelResult = await client.query(
            `SELECT id, name
             FROM ${DB_SCHEMA}.vehicle_models
             WHERE company_id = $1
             AND id = $2
             AND is_active = true`,
            [company_id, model_id]
        );

        if (!modelResult.rowCount) {
            badRequest(
                "Invalid or inactive vehicle model"
            );
        }

        // 14. Fetch latest applicable vehicle price
        const priceResult = await client.query(
            `SELECT *
             FROM ${DB_SCHEMA}.vehicle_prices
             WHERE company_id = $1
             AND model_id = $2
             AND LOWER(TRIM(colour)) = LOWER(TRIM($3))
             AND (branch_id = $4 OR branch_id IS NULL)
             AND effective_from <= CURRENT_DATE
             ORDER BY
                 (branch_id IS NOT NULL) DESC,
                 effective_from DESC,
                 id DESC
             LIMIT 1`,
            [
                company_id,
                model_id,
                colour,
                branch_id
            ]
        );

        if (!priceResult.rowCount) {
            badRequest(
                "Vehicle price not found for selected model and colour"
            );
        }

        const price = priceResult.rows[0];

        // 15. Fetch selected accessories
        let accessories = [];
        let optionalAccessoriesPaise = 0;

        if (accessory_ids.length > 0) {

            const accessoryResult = await client.query(
                `SELECT id, name, brand_type, rate
                 FROM ${DB_SCHEMA}.accessories
                 WHERE company_id = $1
                 AND id = ANY($2::int[])
                 AND is_active = true
                 ORDER BY id`,
                [company_id, accessory_ids]
            );

            if (
                accessoryResult.rowCount !==
                accessory_ids.length
            ) {
                badRequest(
                    "One or more accessories are invalid or inactive"
                );
            }

            accessories = accessoryResult.rows;

            optionalAccessoriesPaise =
                accessories.reduce(
                    (sum, item) =>
                        sum + toPaise(item.rate),
                    0
                );
        }

        // 16. Calculate vehicle price
        const exShowroom = toPaise(price.ex_showroom);

        const subsidy =
            fame_status === "yes"
                ? toPaise(price.central_subsidy)
                : 0;

        const discount = toPaise(price.discount);

        const finalExShowroom =
            exShowroom - subsidy - discount;

        if (finalExShowroom < 0) {
            badRequest(
                "Subsidy and discount exceed ex-showroom price"
            );
        }

        const onRoadPrice =
            finalExShowroom +
            toPaise(price.handling) +
            toPaise(price.insurance) +
            toPaise(price.rto) +
            toPaise(price.hp);

        const compulsoryAccessories =
            toPaise(price.compulsory_acc);

        const ewTecpac =
            include_ew_tecpac
                ? toPaise(price.ew_tecpac)
                : 0;

        const total =
            onRoadPrice +
            compulsoryAccessories +
            optionalAccessoriesPaise +
            ewTecpac;

        if (
            !Number.isSafeInteger(total) ||
            total > 99999999999999
        ) {
            badRequest(
                "Total price exceeds allowed range"
            );
        }

        if (bookingPaise > total) {
            badRequest(
                "Booking amount cannot exceed total price"
            );
        }

        // 17. Prepare price snapshot
        const priceSnapshot = {
            vehicle_price_id: price.id,
            model_id,
            model_name: modelResult.rows[0].name,
            colour: price.colour,
            effective_from: price.effective_from,

            ex_showroom: toAmount(exShowroom),
            central_subsidy: toAmount(subsidy),
            discount: toAmount(discount),

            final_ex_showroom: toAmount(finalExShowroom),

            handling: price.handling,
            insurance: price.insurance,
            rto: price.rto,
            hp: price.hp,

            on_road_price: toAmount(onRoadPrice),

            compulsory_acc:
                toAmount(compulsoryAccessories),

            optional_accessories_total:
                toAmount(optionalAccessoriesPaise),

            include_ew_tecpac,
            ew_tecpac: toAmount(ewTecpac),

            total: toAmount(total)
        };

        // 18. Validate finance details
        let financeSnapshot = null;
        let selectedSchemeId = null;
        let financeTenure = null;
        let financeRate = null;

        if (payment_type === "finance") {

            // Validate tenure
            if (!isValidId(tenure)) {
                badRequest(
                    "Valid EMI tenure is required"
                );
            }

            // Validate interest rate
            if (
                typeof rate !== "number" ||
                !Number.isFinite(rate) ||
                rate < 0 ||
                rate > 100 ||
                !/^\d+(\.\d{1,2})?$/.test(String(rate))
            ) {
                badRequest(
                    "Valid interest rate is required"
                );
            }

            if (financedPaise <= 0) {
                badRequest(
                    "Financed amount must be greater than zero"
                );
            }

            if (bookingPaise > advancePaise) {
                badRequest(
                    "Booking amount cannot exceed advance amount"
                );
            }

            if (advancePaise + financedPaise !== total) {
                badRequest(
                    "Advance and financed amounts must equal total price"
                );
            }

            let scheme = null;

            // Validate selected finance scheme
            if (finance_scheme_id != null) {

                if (!isValidId(finance_scheme_id)) {
                    badRequest(
                        "Invalid finance_scheme_id"
                    );
                }

                const schemeResult = await client.query(
                    `SELECT *
                     FROM ${DB_SCHEMA}.finance_schemes
                     WHERE company_id = $1
                     AND id = $2
                     AND CURRENT_DATE BETWEEN
                         start_date AND end_date`,
                    [
                        company_id,
                        finance_scheme_id
                    ]
                );

                if (!schemeResult.rowCount) {
                    badRequest(
                        "Invalid or expired finance scheme"
                    );
                }

                scheme = schemeResult.rows[0];

                if (tenure > scheme.max_tenure_months) {
                    badRequest(
                        "Tenure exceeds finance scheme limit"
                    );
                }

                if (Number(scheme.interest_rate) !== rate) {
                    badRequest(
                        "Interest rate must match selected scheme"
                    );
                }

                selectedSchemeId = scheme.id;
            }

            const financierName =
                scheme?.bank_name || bank_name?.trim();

            if (!financierName) {
                badRequest(
                    "Bank or financier name is required"
                );
            }

            financeTenure = tenure;
            financeRate = rate;

            financeSnapshot = {
                finance_scheme_id: selectedSchemeId,
                bank_name: financierName,
                scheme_name: scheme?.scheme_name ?? null,
                advance: toAmount(advancePaise),
                financed: toAmount(financedPaise),
                tenure,
                rate,
                processing_fee_pct:
                    scheme?.processing_fee_pct ?? null
            };

        } else {

            // Finance fields not allowed for cash
            if (
                finance_scheme_id != null ||
                bank_name != null ||
                tenure != null ||
                rate != null ||
                advancePaise !== 0 ||
                financedPaise !== 0
            ) {
                badRequest(
                    "Finance details are not allowed for cash payment"
                );
            }
        }

        // 19. Initial booking stage
        const stage = "booked";

        // 20. Insert booking including batch_no
        const result = await client.query(
            `INSERT INTO ${DB_SCHEMA}.bookings (
                company_id,
                customer_id,
                branch_id,
                model_id,
                executive_user_id,
                colour,
                price_snapshot,
                accessories,
                total,
                booking_amount,
                payment_type,
                finance_scheme_id,
                finance_snapshot,
                advance,
                financed,
                tenure,
                rate,
                fame_status,
                fame_ref,
                fame_remarks,
                engine_no,
                battery_no,
                key_no,
                chassis_no,
                stage,
                batch_no,
                exchange,
                exchange_bike,
                exchange_reg_no,
                exchange_noc,
                exchange_rc_book,
                exchange_amount,
                exchange_status
            )
            VALUES (
                $1, $2, $3, $4, $5,
                $6, $7::jsonb, $8::jsonb, $9, $10,
                $11, $12, $13::jsonb, $14, $15,
                $16, $17, $18, $19, $20,
                $21, $22, $23, $24, $25, $26,
                $27, $28, $29, $30, $31, $32, $33
            )
            RETURNING *`,
            [
                company_id,
                customer_id,
                branch_id,
                model_id,
                userId,
                price.colour,

                JSON.stringify(priceSnapshot),
                JSON.stringify(accessories),

                toAmount(total),
                toAmount(bookingPaise),

                payment_type,
                selectedSchemeId,

                financeSnapshot
                    ? JSON.stringify(financeSnapshot)
                    : null,

                toAmount(advancePaise),
                toAmount(financedPaise),

                financeTenure,
                financeRate,

                fame_status ?? null,
                fame_ref?.trim() || null,
                fame_remarks?.trim() || null,

                engine_no?.trim() || null,
                battery_no?.trim() || null,
                key_no?.trim() || null,
                chassis_no?.trim() || null,

                stage,

                // Newly added batch number
                batch_no?.trim() || null,
                exchange,
                exchange ? exchange_bike.trim() : null,
                exchange ? exchange_reg_no.trim().toUpperCase() : null,
                exchange ? exchange_noc : null,
                exchange ? exchange_rc_book : null,
                exchange ? toAmount(exchangePaise) : null,
                exchange ? "pending" : "not_applicable"
            ]
        );

        const booking = result.rows[0];

        // 21. Insert booking event
        await client.query(
            `INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )
            VALUES ($1, $2, NULL, $3, $4, $5)`,
            [
                company_id,
                booking.id,
                stage,
                userId,
                "Booking created"
            ]
        );

        // Commit transaction
        await client.query("COMMIT");

        // Omit exchange details when no exchange was selected
        if (!booking.exchange) {
            delete booking.exchange_bike;
            delete booking.exchange_reg_no;
            delete booking.exchange_noc;
            delete booking.exchange_rc_book;
            delete booking.exchange_amount;
        }

        // 22. Success response
        return res.status(201).json({
            success: true,
            message: "Booking created successfully",
            data: booking
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }

        console.error(
            "Booking API error:",
            error
        );

        if (error.status === 400) {
            return res.status(400).json({
                success: false,
                message: error.message
            });
        }

        if (error.code === "23503") {
            return res.status(400).json({
                success: false,
                message: "Invalid booking reference"
            });
        }

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message: "Booking conflicts with an existing record"
            });
        }

        if (["23514", "22003"].includes(error.code)) {
            return res.status(400).json({
                success: false,
                message: "Invalid booking details"
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to create booking"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});

// Common bookingDetailsQuery

const bookingDetailsQuery = `
    SELECT
        b.*,
        c.customer_code,
        c.name AS customer_name,
        c.mobile,
        TO_CHAR(c.dob, 'YYYY-MM-DD') AS dob,
        c.gender,
        c.address,
        vm.name AS vehicle_model,
        fs.bank_name AS scheme_bank_name,
        fs.scheme_name,
        NULLIF(TRIM(CONCAT_WS(' ', eu.first_name, eu.last_name)), '') AS executive_name

    FROM ${DB_SCHEMA}.bookings b

    LEFT JOIN ${DB_SCHEMA}.users eu
        ON eu.id = b.executive_user_id

    LEFT JOIN ${DB_SCHEMA}.customers c
        ON c.id = b.customer_id
        AND c.company_id = b.company_id

    LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
        ON vm.id = b.model_id
        AND vm.company_id = b.company_id

    LEFT JOIN ${DB_SCHEMA}.finance_schemes fs
        ON fs.id = b.finance_scheme_id
        AND fs.company_id = b.company_id
`;

// ========================================
// GET /api/bookings
// ========================================

router.get("/", async (req, res) => {
    try {
        const company_id = Number(req.query.company_id);

        const {
            branch_id,
            customer_id,
            payment_type
        } = req.query;

        // 1. Validate company ID
        if (!isValidId(company_id)) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        // 2. Check authenticated user
        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 3. Check company access
        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 4. Prepare SQL query
        const values = [company_id];

        let query = `
            ${bookingDetailsQuery}
            WHERE b.company_id = $1
        `;

        // 5. Optional branch filter
        if (branch_id !== undefined) {

            if (!isValidId(Number(branch_id))) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid branch_id"
                });
            }

            values.push(Number(branch_id));

            query += `
                AND b.branch_id = $${values.length}
            `;
        }

        // 5b. Branch-limited people see only their branches (set by the page check)
        if (Array.isArray(req.branchScope)) {
            values.push(req.branchScope);
            query += `
                AND b.branch_id = ANY($${values.length}::int[])
            `;
        }

        // 6. Optional customer filter
        if (customer_id !== undefined) {

            if (!isValidId(Number(customer_id))) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid customer_id"
                });
            }

            values.push(Number(customer_id));

            query += `
                AND b.customer_id = $${values.length}
            `;
        }

        // 7. Optional payment type filter
        if (payment_type !== undefined) {

            if (!["cash", "finance"].includes(payment_type)) {
                return res.status(400).json({
                    success: false,
                    message: "payment_type must be cash or finance"
                });
            }

            values.push(payment_type);

            query += `
                AND b.payment_type = $${values.length}
            `;
        }

        // 8. Latest bookings first
        query += ` ORDER BY b.id DESC`;

        // 9. Execute query
        const result = await pool.query(query, values);

        // 10. Return response
        return res.status(200).json({
            success: true,
            message: "Bookings fetched successfully",
            total_bookings: result.rows.length,
            data: result.rows
        });

    } catch (error) {

        console.error("GET Bookings API error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch bookings"
        });
    }
});

// ========================================
// GET /api/bookings/exchange-pending
// ========================================

router.get("/exchange-pending", async (req, res) => {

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

        const result = await pool.query(`
            SELECT
                b.id AS booking_id,
                b.company_id,
                b.branch_id,
                b.customer_id,

                c.name AS customer_name,
                c.mobile AS customer_mobile,

                b.executive_user_id,
                b.exchange_bike,
                b.exchange_reg_no,
                b.exchange_noc,
                b.exchange_rc_book,
                b.exchange_amount,
                b.exchange_status,
                b.exchange_revision_count,
                b.exchange_remarks,
                b.created_at

            FROM ${DB_SCHEMA}.bookings b

            LEFT JOIN ${DB_SCHEMA}.customers c
                ON c.id = b.customer_id
                AND c.company_id = b.company_id

            WHERE b.company_id = $1
            AND b.exchange = true
            AND b.exchange_status = 'pending'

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
            message: "Pending exchanges fetched successfully",
            total: result.rowCount,
            data: result.rows
        });

    } catch (error) {

        console.error("Pending exchange error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch pending exchanges"
        });
    }
});

// ========================================
// Owner direct request
// ========================================

// Shared auth steps: returns { userId } or sends the response and returns null
const authForCompany = async (req, res, companyId) => {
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

    return { userId };
};

// ========================================
// POST /api/bookings/:booking_id/owner-request
// Salesman asks the owner to release the bike directly
// ========================================

router.post("/:booking_id/owner-request", async (req, res) => {

    let client;

    try {

        const bookingId = Number(req.params.booking_id);
        const { company_id, reason } = req.body || {};

        if (!isValidId(bookingId) || !isValidId(company_id)) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        if (typeof reason !== "string" || !reason.trim()) {
            return res.status(400).json({
                success: false,
                message: "A reason for the request is required"
            });
        }

        const auth = await authForCompany(req, res, company_id);
        if (!auth) return;
        const { userId } = auth;

        client = await pool.connect();
        await client.query("BEGIN");

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [bookingId, company_id]);

        if (!found.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        const booking = found.rows[0];

        // Only the executive who owns the booking can ask
        if (booking.executive_user_id !== userId) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "Only the booking's executive can request owner approval"
            });
        }

        if (booking.stage === "delivered") {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: "Booking is already delivered"
            });
        }

        if (!["none", "rejected"].includes(booking.owner_request_status)) {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: `Owner request is already ${booking.owner_request_status}`
            });
        }

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET owner_request_status = 'pending',
                owner_request_reason = $1,
                owner_requested_by = $2,
                owner_requested_at = NOW(),
                owner_reviewed_by = NULL,
                owner_reviewed_at = NULL,
                owner_remarks = NULL,
                owner_request_count = owner_request_count + 1,
                updated_at = NOW()

            WHERE id = $3
            AND company_id = $4

            RETURNING *
        `, [reason.trim(), userId, bookingId, company_id]);

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id, booking_id, from_stage, to_stage, by_user, note
            )
            VALUES ($1, $2, $3, $3, $4, $5)
        `, [
            company_id,
            bookingId,
            booking.stage,
            userId,
            JSON.stringify({
                action: "owner_request",
                previous_status: booking.owner_request_status,
                new_status: "pending",
                reason: reason.trim()
            })
        ]);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Owner request sent successfully",
            data: updated.rows[0]
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        console.error("Owner request error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to send owner request"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});

// ========================================
// GET /api/bookings/owner-requests
// ?company_id=1                 owner: pending requests (or ?status=)
// ?company_id=1&mine=true       salesman: own requests, any status
// ========================================

router.get("/owner-requests", async (req, res) => {

    try {

        const companyId = Number(req.query.company_id);
        const mine = req.query.mine === "true";
        const status = req.query.status || "pending";

        if (!isValidId(companyId)) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        if (!["pending", "approved", "rejected"].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "status must be pending, approved or rejected"
            });
        }

        const auth = await authForCompany(req, res, companyId);
        if (!auth) return;
        const { userId } = auth;

        const params = [companyId, userId];

        const filter = mine
            ? `AND b.executive_user_id = $2
               AND b.owner_request_status <> 'none'`
            : `AND b.owner_request_status = $3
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
                    AND r.key = 'owner'
                    AND (
                        mr.branch_id IS NULL
                        OR mr.branch_id = b.branch_id
                    )
               )`;

        if (!mine) {
            params.push(status);
        }

        const result = await pool.query(`
            SELECT
                b.id AS booking_id,
                b.company_id,
                b.branch_id,
                b.customer_id,
                c.name AS customer_name,
                c.mobile AS customer_mobile,
                vm.name AS vehicle_model,
                b.colour,
                b.payment_type,
                b.total,
                b.booking_amount,
                b.stage,
                b.executive_user_id,
                b.owner_request_status,
                b.owner_request_reason,
                b.owner_requested_at,
                b.owner_reviewed_at,
                b.owner_remarks,
                b.owner_request_count

            FROM ${DB_SCHEMA}.bookings b

            LEFT JOIN ${DB_SCHEMA}.customers c
                ON c.id = b.customer_id
                AND c.company_id = b.company_id

            LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
                ON vm.id = b.model_id
                AND vm.company_id = b.company_id

            WHERE b.company_id = $1
            ${filter}

            ORDER BY b.owner_requested_at DESC NULLS LAST, b.id DESC
        `, params);

        return res.status(200).json({
            success: true,
            message: "Owner requests fetched successfully",
            total: result.rowCount,
            data: result.rows
        });

    } catch (error) {

        console.error("Owner requests list error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch owner requests"
        });
    }
});

// ========================================
// PATCH /api/bookings/:booking_id/owner-approval
// Owner approves or rejects. An approved booking then waits for the manager
// to allocate a bike (see allocation-pending and allocate below).
// ========================================

router.patch("/:booking_id/owner-approval", async (req, res) => {

    let client;

    try {

        const bookingId = Number(req.params.booking_id);
        const { company_id, status, remarks } = req.body || {};

        if (!isValidId(bookingId) || !isValidId(company_id)) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        if (!["approved", "rejected"].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "status must be approved or rejected"
            });
        }

        if (
            status === "rejected" &&
            (typeof remarks !== "string" || !remarks.trim())
        ) {
            return res.status(400).json({
                success: false,
                message: "Rejection remarks are required"
            });
        }

        const auth = await authForCompany(req, res, company_id);
        if (!auth) return;
        const { userId } = auth;

        client = await pool.connect();
        await client.query("BEGIN");

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [bookingId, company_id]);

        if (!found.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        const booking = found.rows[0];

        if (!(await hasExchangeRole(
            client, userId, company_id, booking.branch_id, ["owner"]
        ))) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "Owner access required"
            });
        }

        if (booking.owner_request_status !== "pending") {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: "Only pending owner requests can be reviewed"
            });
        }

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET owner_request_status = $1,
                owner_reviewed_by = $2,
                owner_reviewed_at = NOW(),
                owner_remarks = $3,
                updated_at = NOW()

            WHERE id = $4
            AND company_id = $5

            RETURNING *
        `, [
            status,
            userId,
            remarks?.trim() || null,
            bookingId,
            company_id
        ]);

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id, booking_id, from_stage, to_stage, by_user, note
            )
            VALUES ($1, $2, $3, $3, $4, $5)
        `, [
            company_id,
            bookingId,
            booking.stage,
            userId,
            JSON.stringify({
                action: "owner_review",
                previous_status: booking.owner_request_status,
                new_status: status,
                remarks: remarks?.trim() || null
            })
        ]);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: `Owner request ${status} successfully`,
            data: updated.rows[0]
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        console.error("Owner approval error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to review owner request"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});

// ========================================
// Allocation and delivery (owner-approved bookings)
// Flow: owner approves -> manager allocates -> accountant issues the
// gate pass -> delivery is completed.
// ========================================

const ALLOCATE_ROLES = ["manager", "admin"];
const DELIVER_ROLES = ["accountant", "admin"];

const cleanText = (v) =>
    typeof v === "string" && v.trim() ? v.trim() : null;



// ========================================
// PATCH /api/bookings/:booking_id/do-received
// Confirm finance delivery order received
// ========================================

router.patch("/:booking_id/do-received", async (req, res) => {

    let client;

    try {

        // 1. Extract request parameters

        const bookingId = Number(req.params.booking_id);

        const {
            company_id,
            do_number
        } = req.body || {};


        // 2. Validate required IDs

        if (
            !isValidId(bookingId) ||
            !isValidId(company_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }


        // 3. Validate DO number

        const doNumber = cleanText(do_number);

        if (!doNumber) {
            return res.status(400).json({
                success: false,
                message: "DO number is required"
            });
        }

        if (doNumber.length > 100) {
            return res.status(400).json({
                success: false,
                message: "DO number cannot exceed 100 characters"
            });
        }


        // 4. Authenticate and verify company access

        const auth = await authForCompany(
            req,
            res,
            company_id
        );

        if (!auth) return;

        const { userId } = auth;


        // 5. Start transaction

        client = await pool.connect();

        await client.query("BEGIN");


        // 6. Fetch and lock booking

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [
            bookingId,
            company_id
        ]);

        if (!found.rowCount) {

            await client.query("ROLLBACK");

            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        const booking = found.rows[0];


        // 7. Verify employee permission

        const hasPermission = await hasExchangeRole(
            client,
            userId,
            company_id,
            booking.branch_id,
            ["admin", "accountant"]
        );

        if (!hasPermission) {

            await client.query("ROLLBACK");

            return res.status(403).json({
                success: false,
                message: "Admin or accountant access required"
            });
        }


        // 8. Verify finance booking

        if (booking.payment_type !== "finance") {

            await client.query("ROLLBACK");

            return res.status(400).json({
                success: false,
                message: "DO confirmation is only applicable to finance bookings"
            });
        }


        // 9. Prevent confirmation after delivery

        if (
            booking.stage === "delivered" ||
            booking.delivered_at ||
            booking.allocation_status === "delivered"
        ) {

            await client.query("ROLLBACK");

            return res.status(409).json({
                success: false,
                message: "Vehicle is already delivered"
            });
        }


        // 10. Prevent duplicate DO confirmation

        if (booking.do_received_at) {

            if (
                cleanText(booking.do_number)?.toLowerCase() ===
               doNumber.toLowerCase()
            ) {

                await client.query("COMMIT");

                return res.status(200).json({
                    success: true,
                    message: "DO is already confirmed",
                    data: booking
                });
            }

            await client.query("ROLLBACK");

            return res.status(409).json({
                success: false,
                message: "A different DO number is already confirmed for this booking"
            });
        }


        // 11. Validate booking stage

        const allowedStages = [
            "booked",
            "booking_paid",
            "payment_completed",
            "do_received",
            "allocated",
            "handover_scheduled",
            "allocation_approved",
            "gate_pass_issued",
            "delivered"
        ];

        if (!allowedStages.includes(booking.stage)) {

            await client.query("ROLLBACK");

            return res.status(409).json({
                success: false,
                message: "Booking is not eligible for DO confirmation"
            });
        }


        // 12. Determine updated stage

        let currentStage = booking.stage;

        if (
            ["booked", "booking_paid"].includes(
                booking.stage
            ) &&
            !booking.allocated_at
        ) {
            currentStage = "do_received";
        }


        // 13. Update DO details

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET do_number = $1,
                do_received_at = NOW(),
                do_received_by = $2,
                stage = $3,
                updated_at = NOW()

            WHERE id = $4
            AND company_id = $5

            RETURNING *
        `, [
            doNumber,
            userId,
            currentStage,
            bookingId,
            company_id
        ]);


        // 14. Insert booking event

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )

            VALUES ($1, $2, $3, $4, $5, $6)
        `, [
            company_id,
            bookingId,
            booking.stage,
            currentStage,
            userId,
            JSON.stringify({
                action: "do_received",
                do_number: doNumber,
                message: "Finance delivery order received"
            })
        ]);


        // 15. Commit transaction

        await client.query("COMMIT");


        // 16. Return success response

        return res.status(200).json({
            success: true,
            message: "DO received successfully",
            data: updated.rows[0]
        });


    } catch (error) {

    if (client) {
        await client.query("ROLLBACK")
            .catch(console.error);
    }

    // Prevent duplicate DO numbers
    if (
        error.code === "23505" &&
        error.constraint === "bookings_company_do_number_uidx"
    ) {
        return res.status(409).json({
            success: false,
            message: "DO number is already assigned to another booking"
        });
    }

    console.error(
        "DO received API error:",
        error
    );

    return res.status(500).json({
        success: false,
        message: "Failed to confirm DO received"
    });

} finally {

    if (client) {
        client.release();
    }
}
});



// ========================================
// GET /api/bookings/allocation-pending
// Regular and owner-approved bookings
// ========================================

router.get("/allocation-pending", async (req, res) => {

    try {

        // 1. Validate company ID

        const companyId = Number(req.query.company_id);

        const branchId = req.query.branch_id !== undefined
            ? Number(req.query.branch_id)
            : null;

        if (
            !isValidId(companyId) ||
            (branchId !== null && !isValidId(branchId))
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid company_id or branch_id"
            });
        }


        // 2. Authenticate user

        const auth = await authForCompany(
            req,
            res,
            companyId
        );

        if (!auth) return;


        // 3. Prepare query parameters

        const params = [
            companyId,
            auth.userId,
            ALLOCATE_ROLES
        ];


        // 4. Fetch eligible bookings

        let query = `

            SELECT

                b.id AS booking_id,
                b.company_id,
                b.branch_id,
                b.customer_id,

                c.name AS customer_name,
                c.mobile AS customer_mobile,

                b.model_id,
                vm.name AS vehicle_model,
                b.colour,

                b.payment_type,
                b.total,
                b.booking_amount,
                b.advance,
                b.financed,

                COALESCE(p.total_paid, 0)
                    AS total_paid,

                CASE
    WHEN b.payment_type = 'finance'
        THEN GREATEST(b.total - b.financed, 0)
    ELSE b.total
END AS required_customer_payment,

GREATEST(
    CASE
        WHEN b.payment_type = 'finance'
            THEN GREATEST(b.total - b.financed, 0)
        ELSE b.total
    END - COALESCE(p.total_paid, 0),
    0
) AS remaining_amount,

(
    COALESCE(p.total_paid, 0)
        >= b.booking_amount
    AND COALESCE(p.total_paid, 0) > 0
) AS booking_paid,

(
    COALESCE(p.total_paid, 0) >=
        CASE
            WHEN b.payment_type = 'finance'
                THEN GREATEST(b.total - b.financed, 0)
            ELSE b.total
        END
) AS payment_completed,

                b.stage,
                b.allocation_status,

                b.do_number,
                b.do_received_at,

                b.exchange,
                b.exchange_status,

                b.owner_request_status,
                b.owner_request_reason,
                b.owner_remarks,
                b.owner_reviewed_at,

                b.created_at,

                CASE

                    WHEN b.owner_request_status = 'approved'
                        THEN 'owner_approved'

                    WHEN b.payment_type = 'finance'
                       AND b.do_received_at IS NOT NULL
                       AND NULLIF(TRIM(b.do_number), '') IS NOT NULL
                       THEN 'finance_do_received'

                    WHEN b.payment_type = 'finance'
                    THEN 'finance_do_pending'

                    WHEN b.payment_type = 'cash'
                        THEN 'cash_booking_paid'

                END AS allocation_source


            FROM ${DB_SCHEMA}.bookings b


            LEFT JOIN ${DB_SCHEMA}.customers c
                ON c.id = b.customer_id
                AND c.company_id = b.company_id


            LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
                ON vm.id = b.model_id
                AND vm.company_id = b.company_id


            LEFT JOIN (

                SELECT
                    company_id,
                    booking_id,
                    SUM(amount) AS total_paid

                FROM ${DB_SCHEMA}.receipts

                WHERE company_id = $1
                AND status = 'posted'

                GROUP BY company_id, booking_id

            ) p

                ON p.booking_id = b.id
                AND p.company_id = b.company_id


            WHERE b.company_id = $1


            -- Booking must be awaiting allocation

            AND b.allocation_status IN (
                'pending',
                'released'
            )

            AND b.allocated_at IS NULL

            AND b.delivered_at IS NULL

            AND b.stage IN (
                'booked',
                'booking_paid',
                'payment_completed',
                'do_received'
            )


            -- Exchange approval validation

            AND b.exchange_status IN (
                'not_applicable',
                'approved'
            )


            -- Allocation eligibility

            AND (

                -- Owner-approved booking

                b.owner_request_status = 'approved'


                OR


                -- Regular cash booking

                (
                    b.payment_type = 'cash'

                    AND COALESCE(p.total_paid, 0)
                        >= b.booking_amount

                    AND COALESCE(p.total_paid, 0) > 0
                )


                OR


                -- Regular finance booking

               (
    b.payment_type = 'finance'

    AND COALESCE(p.total_paid, 0)
        >= GREATEST(b.total - b.financed, 0)
)
            )


            -- Manager or admin branch permission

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

                AND r.key = ANY($3::text[])

                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = b.branch_id
                )
            )
        `;


        // 5. Optional branch filter

        if (branchId !== null) {

            params.push(branchId);

            query += `
                AND b.branch_id = $${params.length}
            `;
        }


        // 6. Oldest eligible booking first

        query += `
            ORDER BY
                b.created_at ASC,
                b.id ASC
        `;


        // 7. Execute query

        const result = await pool.query(
            query,
            params
        );


        // 8. Return response

        return res.status(200).json({

            success: true,

            message:
                "Bookings awaiting allocation fetched successfully",

            total: result.rowCount,

            data: result.rows
        });


    } catch (error) {

        console.error(
            "Allocation pending error:",
            error
        );

        return res.status(500).json({

            success: false,

            message:
                "Failed to fetch bookings awaiting allocation"
        });
    }
});





// ========================================
// GET /api/bookings/payment-overdue
// Fetch allocated bookings with overdue payments
// ========================================

router.get("/payment-overdue", async (req, res) => {

    try {

        // 1. Validate company and branch IDs

        const companyId = Number(req.query.company_id);

        const branchId = req.query.branch_id !== undefined
            ? Number(req.query.branch_id)
            : null;

        if (
            !isValidId(companyId) ||
            (branchId !== null && !isValidId(branchId))
        ) {

            return res.status(400).json({
                success: false,
                message: "Invalid company_id or branch_id"
            });
        }


        // 2. Authenticate user

        const auth = await authForCompany(
            req,
            res,
            companyId
        );

        if (!auth) return;


        // 3. Prepare query parameters

        const params = [
            companyId,
            auth.userId,
            ALLOCATE_ROLES
        ];


        // 4. Fetch overdue bookings

        let query = `

            SELECT

                b.id AS booking_id,
                b.company_id,
                b.branch_id,
                b.customer_id,

                c.name AS customer_name,
                c.mobile AS customer_mobile,

                b.model_id,
                vm.name AS vehicle_model,
                b.colour,

                b.chassis_no,
                b.key_no,
                b.batch_no,

                b.payment_type,
                b.total,
                b.booking_amount,

                COALESCE(p.total_paid, 0)
                    AS total_paid,

                GREATEST(
                    b.total - COALESCE(p.total_paid, 0),
                    0
                ) AS remaining_amount,

                b.stage,
                b.allocation_status,

                b.allocated_at,
                b.allocated_by,
                b.payment_due_at,

                NOW() - b.payment_due_at
                    AS overdue_duration,

                FLOOR(
                    EXTRACT(
                        EPOCH FROM
                        (NOW() - b.payment_due_at)
                    ) / 3600
                )::integer AS overdue_hours,

                'overdue' AS payment_status,

                b.owner_request_status,
                b.exchange_status

            FROM ${DB_SCHEMA}.bookings b


            LEFT JOIN ${DB_SCHEMA}.customers c

                ON c.id = b.customer_id

                AND c.company_id = b.company_id


            LEFT JOIN ${DB_SCHEMA}.vehicle_models vm

                ON vm.id = b.model_id

                AND vm.company_id = b.company_id


            LEFT JOIN (

                SELECT
                    company_id,
                    booking_id,
                    SUM(amount) AS total_paid

                FROM ${DB_SCHEMA}.receipts

                WHERE company_id = $1

                AND status = 'posted'

                GROUP BY company_id, booking_id

            ) p

                ON p.booking_id = b.id

                AND p.company_id = b.company_id


            WHERE b.company_id = $1


            -- Cash bookings only

            AND b.payment_type = 'cash'


            -- Vehicle must be allocated

            AND b.allocation_status IN (
                'allocated',
                'expired'
            )

            AND b.allocated_at IS NOT NULL

            AND b.delivered_at IS NULL

            AND b.stage <> 'delivered'


            -- Payment deadline must be exceeded

            AND b.payment_due_at IS NOT NULL

            AND b.payment_due_at <= NOW()


            -- Outstanding payment must exist

            AND COALESCE(p.total_paid, 0) < b.total


            -- Manager or admin branch access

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

                AND r.key = ANY($3::text[])

                AND (

                    mr.branch_id IS NULL

                    OR mr.branch_id = b.branch_id
                )
            )
        `;


        // 5. Optional branch filter

        if (branchId !== null) {

            params.push(branchId);

            query += `
                AND b.branch_id = $${params.length}
            `;
        }


        // 6. Oldest overdue payment first

        query += `
            ORDER BY
                b.payment_due_at ASC,
                b.id ASC
        `;


        // 7. Execute query

        const result = await pool.query(
            query,
            params
        );


        // 8. Return response

        return res.status(200).json({

            success: true,

            message:
                "Overdue payment bookings fetched successfully",

            total: result.rowCount,

            data: result.rows
        });


    } catch (error) {

        console.error(
            "Overdue payment API error:",
            error
        );

        return res.status(500).json({

            success: false,

            message:
                "Failed to fetch overdue payment bookings"
        });
    }
});


// ========================================
// PATCH /api/bookings/:booking_id/allocate
// Manager allocates the bike. The owner already approved, so the queue and
// payment checks do not apply. Creates the pending gate pass.
// ========================================


// ========================================
// PATCH /api/bookings/:booking_id/allocate
// Regular and owner-approved allocation
// ========================================

router.patch("/:booking_id/allocate", async (req, res) => {

    let client;

    try {

        // 1. Extract request details

        const bookingId = Number(req.params.booking_id);

        const body = req.body || {};

        const company_id = Number(body.company_id);

        const chassisNo = cleanText(body.chassis_no);
        const keyNo = cleanText(body.key_no);
        const batchNo = cleanText(body.batch_no);


        // 2. Validate IDs

        if (
            !isValidId(bookingId) ||
            !isValidId(company_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }


        // 3. Validate vehicle details

        if (!chassisNo || !keyNo || !batchNo) {

            return res.status(400).json({
                success: false,
                message: "chassis_no, key_no and batch_no are required"
            });
        }


        // Common error helper

        const fail = (status, message) => {

            const error = new Error(message);

            error.status = status;

            throw error;
        };


        // 4. Authenticate user

        const auth = await authForCompany(
            req,
            res,
            company_id
        );

        if (!auth) return;

        const { userId } = auth;


        // 5. Start transaction

        client = await pool.connect();

        await client.query("BEGIN");


        // 6. Fetch and lock booking

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings

            WHERE id = $1
            AND company_id = $2

            FOR UPDATE
        `, [
            bookingId,
            company_id
        ]);

        if (!found.rowCount) {
            fail(404, "Booking not found");
        }

        const booking = found.rows[0];


        // 7. Verify manager or admin access

        if (!(await hasExchangeRole(
            client,
            userId,
            company_id,
            booking.branch_id,
            ALLOCATE_ROLES
        ))) {

            fail(
                403,
                "Manager or admin access required"
            );
        }


        // 8. Prevent duplicate allocation

        if (
            booking.allocated_at ||
            booking.delivered_at ||
            !["pending", "released"].includes(
                booking.allocation_status
            )
        ) {

            fail(
                409,
                "Booking is already allocated or unavailable"
            );
        }


        // 9. Validate booking stage

        if (![
            "booked",
            "booking_paid",
            "payment_completed",
            "do_received"
        ].includes(booking.stage)) {

            fail(
                409,
                "Booking stage is not eligible for allocation"
            );
        }


        // 10. Validate exchange approval

        if (![
            "not_applicable",
            "approved"
        ].includes(booking.exchange_status)) {

            fail(
                409,
                "Exchange approval is required before allocation"
            );
        }


        // 11. Serialize allocation within company

        await client.query(`
            SELECT pg_advisory_xact_lock(
                $1::integer,
                $2::integer
            )
        `, [
            20261209,
            company_id
        ]);


        // 12. Calculate actual posted payments

        const paymentResult = await client.query(`
            SELECT
                COALESCE(SUM(amount), 0)
                    AS total_paid

            FROM ${DB_SCHEMA}.receipts

            WHERE company_id = $1
            AND booking_id = $2
            AND status = 'posted'
        `, [
            company_id,
            bookingId
        ]);

        const totalPaid = toPaise(
            paymentResult.rows[0].total_paid
        );

        const totalAmount = toPaise(
            booking.total
        );

        const bookingAmount = toPaise(
            booking.booking_amount
        );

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

const requiredCustomerPayment = Math.max(
    0,
    totalAmount - financedAmount
);

const remainingAmount = Math.max(
    0,
    requiredCustomerPayment - totalPaid
);

const isFullyPaid =
    remainingAmount === 0;


        // 13. Determine allocation eligibility

        const isOwnerApproved =
            booking.owner_request_status === "approved";

        const isCashEligible =
            booking.payment_type === "cash" &&
            totalPaid >= bookingAmount &&
            totalPaid > 0;

       const requiredDownPayment =
    booking.payment_type === "finance"
        ? requiredCustomerPayment
        : 0;

       const isFinanceEligible =
    booking.payment_type === "finance" &&
    totalPaid >= requiredDownPayment;


        if (
            !isOwnerApproved &&
            !isCashEligible &&
            !isFinanceEligible
        ) {

            fail(
                409,
                "Booking payment or finance down payment is required"
            );
        }


        // 14. Determine allocation source

        let allocationSource;

        if (isOwnerApproved) {

            allocationSource = "owner_approved";

        } else if (isCashEligible) {

            allocationSource = "cash_booking_paid";

        } else {

           allocationSource =
          booking.do_received_at &&
          cleanText(booking.do_number)
        ? "finance_do_received"
        : "finance_do_pending";

        }


        // 15. Validate FIFO allocation queue
        // Owner-approved bookings bypass FIFO

        if (!isOwnerApproved) {

            const queueResult = await client.query(`
                SELECT b.id AS booking_id

                FROM ${DB_SCHEMA}.bookings b

                LEFT JOIN (

                    SELECT
                        company_id,
                        booking_id,
                        SUM(amount) AS total_paid

                    FROM ${DB_SCHEMA}.receipts

                    WHERE company_id = $1
                    AND status = 'posted'

                    GROUP BY company_id, booking_id

                ) p

                    ON p.booking_id = b.id
                    AND p.company_id = b.company_id


                WHERE b.company_id = $1

                AND b.branch_id = $2

                AND b.model_id = $3

                AND LOWER(TRIM(b.colour)) =
                    LOWER(TRIM($4))

                AND b.allocation_status IN (
                    'pending',
                    'released'
                )

                AND b.allocated_at IS NULL

                AND b.delivered_at IS NULL

                AND b.stage IN (
                    'booked',
                    'booking_paid',
                    'payment_completed',
                    'do_received'
                )

                AND b.exchange_status IN (
                    'not_applicable',
                    'approved'
                )

                AND (

                    b.owner_request_status = 'approved'

                    OR

                    (
                        b.payment_type = 'cash'

                        AND COALESCE(p.total_paid, 0)
                            >= b.booking_amount

                        AND COALESCE(p.total_paid, 0) > 0
                    )

                    OR

                    (
    b.payment_type = 'finance'

    AND COALESCE(p.total_paid, 0)
        >= GREATEST(b.total - b.financed, 0)
)
                )

                ORDER BY
                    b.created_at ASC,
                    b.id ASC

                LIMIT 1

            `, [
                company_id,
                booking.branch_id,
                booking.model_id,
                booking.colour
            ]);

            const firstBooking =
                queueResult.rows[0];

            if (
                firstBooking &&
                firstBooking.booking_id !== bookingId
            ) {

                fail(
                    409,
                    `Booking ${firstBooking.booking_id} must be allocated first`
                );
            }
        }


        // 16. Prevent duplicate chassis number

        const duplicate = await client.query(`
            SELECT id

            FROM ${DB_SCHEMA}.bookings

            WHERE company_id = $1

            AND UPPER(TRIM(chassis_no)) =
                UPPER(TRIM($2))

            AND id <> $3

            LIMIT 1
        `, [
            company_id,
            chassisNo,
            bookingId
        ]);

        if (duplicate.rowCount) {

            fail(
                409,
                "Chassis number is already allocated"
            );
        }


        // 17. Determine payment deadline
        // Apply 48-hour deadline to unpaid cash bookings

        const requiresPaymentDeadline =
            booking.payment_type === "cash" &&
            !isFullyPaid;


        // 18. Update booking allocation

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET chassis_no = $1,

                key_no = $2,

                batch_no = $3,

                stage = 'allocated',

                allocation_status = 'allocated',

                allocated_at = NOW(),

                allocated_by = $4,

                payment_due_at = CASE

                    WHEN $7::boolean = true

                    THEN NOW() + INTERVAL '48 hours'

                    ELSE NULL

                END,

                allocation_released_at = NULL,

                allocation_released_by = NULL,

                allocation_release_reason = NULL,

                handover_scheduled_at = NULL,

                handover_scheduled_by = NULL,

                handover_remarks = NULL,

                allocation_approved_at = NULL,

                allocation_approved_by = NULL,

                updated_at = NOW()

            WHERE id = $5

            AND company_id = $6

            RETURNING *
        `, [
            chassisNo.toUpperCase(),
            keyNo,
            batchNo,
            userId,
            bookingId,
            company_id,
            requiresPaymentDeadline
        ]);


        // 19. Record booking event

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (

                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )

            VALUES (
                $1, $2, $3, 'allocated', $4, $5
            )
        `, [
            company_id,
            bookingId,
            booking.stage,
            userId,

            JSON.stringify({

                action: "bike_allocated",

                allocation_source: allocationSource,

                chassis_no: chassisNo.toUpperCase(),

                key_no: keyNo,

                batch_no: batchNo,

                total_paid: toAmount(totalPaid),

                remaining_amount:
                    toAmount(remainingAmount),

                payment_due_at:
                    updated.rows[0].payment_due_at
            })
        ]);


        // Gate pass will be handled during
        // final allocation approval.


        // 20. Commit transaction

        await client.query("COMMIT");


        // 21. Return response

        return res.status(200).json({

            success: true,

            message: "Bike allocated successfully",

            data: {

                ...updated.rows[0],

                allocation_source: allocationSource,

                required_customer_payment:
    toAmount(requiredCustomerPayment),

total_paid:
    toAmount(totalPaid),

remaining_amount:
    toAmount(remainingAmount),

payment_completed: isFullyPaid,

                gate_pass_id: null
            }
        });


    } catch (error) {

        if (client) {

            await client.query("ROLLBACK")
                .catch(console.error);
        }

        if (error.code === "23505") {

            return res.status(409).json({

                success: false,

                message: "Chassis number is already allocated"
            });
        }

        console.error(
            "Allocate booking error:",
            error
        );

        return res.status(
            error.status || 500
        ).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to allocate bike"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});




 // ========================================
 // PATCH /api/bookings/:booking_id/schedule-handover
 // ========================================

router.patch("/:booking_id/schedule-handover", async (req, res) => {

    let client;

    try {

        // 1. Extract request details

        const bookingId = Number(req.params.booking_id);

        const {
            company_id,
            handover_scheduled_at,
            delivery_required_at,
            handover_remarks
        } = req.body || {};

        const companyId = Number(company_id);

        // 2. Validate IDs

        if (
            !isValidId(bookingId) ||
            !isValidId(companyId)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        // 3. Validate handover date

        if (
            typeof handover_scheduled_at !== "string" ||
            !handover_scheduled_at.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Handover scheduled date is required"
            });
        }

        const scheduledDate = new Date(handover_scheduled_at);

        if (Number.isNaN(scheduledDate.getTime())) {
            return res.status(400).json({
                success: false,
                message: "Invalid handover scheduled date"
            });
        }

        if (scheduledDate.getTime() <= Date.now()) {
            return res.status(400).json({
                success: false,
                message: "Handover date must be in the future"
            });
        }

        if (
            handover_remarks != null &&
            typeof handover_remarks !== "string"
        ) {
            return res.status(400).json({
                success: false,
                message: "Handover remarks must be a string"
            });
        }

        // Omitted means retain the customer's existing requested delivery time.
        const requiredAt = delivery_required_at === undefined
            ? undefined
            : parseDeliveryRequiredAt(delivery_required_at);

        // Common error helper

        const fail = (status, message) => {
            const error = new Error(message);
            error.status = status;
            throw error;
        };

        // 4. Authenticate user

        const auth = await authForCompany(
            req,
            res,
            companyId
        );

        if (!auth) return;

        const { userId } = auth;

        // 5. Start transaction

        client = await pool.connect();

        await client.query("BEGIN");

        // 6. Fetch and lock booking

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [
            bookingId,
            companyId
        ]);

        if (!found.rowCount) {
            fail(404, "Booking not found");
        }

        const booking = found.rows[0];

        // 7. Validate manager or admin access

        if (!(await hasExchangeRole(
            client,
            userId,
            companyId,
            booking.branch_id,
            ALLOCATE_ROLES
        ))) {
            fail(403, "Manager or admin access required");
        }

        // 8. Validate bike allocation

        if (
            booking.allocation_status !== "allocated" ||
            !booking.allocated_at ||
            !booking.chassis_no
        ) {
            fail(
                409,
                "Bike must be allocated before scheduling handover"
            );
        }

        // 9. Validate delivery status

        if (booking.delivered_at) {
            fail(409, "Bike is already delivered");
        }

        // 10. Validate booking stage

        if (![
            "allocated",
            "handover_scheduled"
        ].includes(booking.stage)) {
            fail(
                409,
                "Booking stage is not eligible for handover"
            );
        }

        // 12. Validate overdue cash payment

        if (
            booking.payment_type === "cash" &&
            booking.payment_due_at &&
            new Date(booking.payment_due_at).getTime() <= Date.now()
        ) {

            const paymentResult = await client.query(`
                SELECT COALESCE(SUM(amount), 0) AS total_paid
                FROM ${DB_SCHEMA}.receipts
                WHERE company_id = $1
                AND booking_id = $2
                AND status = 'posted'
            `, [
                companyId,
                bookingId
            ]);

            const totalPaid = toPaise(
                paymentResult.rows[0].total_paid
            );

            const totalAmount = toPaise(booking.total);

            if (totalPaid < totalAmount) {
                fail(
                    409,
                    "Payment deadline expired. Outstanding payment is pending"
                );
            }
        }

        // 13. Update handover details

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET handover_scheduled_at = $1,
                handover_scheduled_by = $2,
                handover_remarks = $3,
                delivery_required_at = COALESCE($6::timestamptz, delivery_required_at),
                stage = 'handover_scheduled',
                updated_at = NOW()

            WHERE id = $4
            AND company_id = $5

            RETURNING
                id,
                company_id,
                customer_id,
                branch_id,
                payment_type,
                chassis_no,
                do_number,
                allocation_status,
                stage,
                handover_scheduled_at,
                delivery_required_at,
                handover_scheduled_by,
                handover_remarks,
                updated_at
        `, [
            scheduledDate.toISOString(),
            userId,
            cleanText(handover_remarks) || null,
            bookingId,
            companyId,
            requiredAt ?? null
        ]);

        // 14. Record booking event

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )

            VALUES (
                $1, $2, $3, 'handover_scheduled', $4, $5
            )
        `, [
            companyId,
            bookingId,
            booking.stage,
            userId,
            JSON.stringify({
                action: booking.handover_scheduled_at
                    ? "handover_rescheduled"
                    : "handover_scheduled",
                previous_scheduled_at:
                    booking.handover_scheduled_at,
                handover_scheduled_at:
                    scheduledDate.toISOString(),
                previous_delivery_required_at:
                    booking.delivery_required_at ?? null,
                delivery_required_at:
                    updated.rows[0].delivery_required_at,
                handover_remarks:
                    cleanText(handover_remarks) || null
            })
        ]);

        // 15. Commit transaction

        await client.query("COMMIT");

        // 16. Return success response

        return res.status(200).json({
            success: true,
            message: "Handover scheduled successfully",
            data: updated.rows[0]
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        console.error("Schedule handover error:", error);

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to schedule handover"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});



// ========================================
// PATCH /api/bookings/:booking_id/delivery-required
// Reschedule only the customer's requested date, even after gate pass issue.
// ========================================
router.patch("/:booking_id/delivery-required", async (req, res) => {
    let client;
    try {
        const bookingId = Number(req.params.booking_id);
        const companyId = Number(req.body?.company_id);
        if (!isValidId(bookingId) || !isValidId(companyId)) {
            badRequest("Valid booking_id and company_id are required");
        }
        const requiredAt = parseDeliveryRequiredAt(req.body?.delivery_required_at);
        const auth = await authForCompany(req, res, companyId);
        if (!auth) return;

        client = await pool.connect();
        await client.query("BEGIN");
        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1 AND company_id = $2
            FOR UPDATE
        `, [bookingId, companyId]);
        if (!found.rowCount) {
            throw Object.assign(new Error("Booking not found"), { status: 404 });
        }
        const booking = found.rows[0];
        if (!(await hasExchangeRole(
            client, auth.userId, companyId, booking.branch_id, ALLOCATE_ROLES
        ))) {
            throw Object.assign(new Error("Manager or admin access required"), { status: 403 });
        }

        assertDeliveryRequiredEditable(booking);

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings
            SET delivery_required_at = $1, updated_at = NOW()
            WHERE id = $2 AND company_id = $3
            RETURNING id, company_id, branch_id, stage, allocation_status,
                handover_scheduled_at, delivery_required_at, updated_at
        `, [requiredAt, bookingId, companyId]);

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id, booking_id, from_stage, to_stage, by_user, note
            )
            VALUES ($1, $2, $3, $3, $4, $5)
        `, [companyId, bookingId, booking.stage, auth.userId, JSON.stringify({
            action: booking.delivery_required_at
                ? "delivery_required_rescheduled"
                : "delivery_required_set",
            previous_delivery_required_at: booking.delivery_required_at ?? null,
            delivery_required_at: requiredAt
        })]);

        await client.query("COMMIT");
        return res.status(200).json({
            success: true,
            message: "Customer-required delivery date updated successfully",
            data: updated.rows[0]
        });
    } catch (error) {
        if (client) await client.query("ROLLBACK").catch(console.error);
        if (!error.status) console.error("Delivery requirement update error:", error);
        return res.status(error.status || 500).json({
            success: false,
            message: error.status ? error.message : "Failed to update customer-required delivery date"
        });
    } finally {
        if (client) client.release();
    }
});

// ========================================
// PATCH /api/bookings/:booking_id/approve-allocation
// ========================================

router.patch("/:booking_id/approve-allocation", async (req, res) => {

    let client;

    try {

        const bookingId = Number(req.params.booking_id);
        const companyId = Number(req.body?.company_id);

        // 1. Validate IDs

        if (
            !isValidId(bookingId) ||
            !isValidId(companyId)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        const fail = (status, message) => {
            const error = new Error(message);
            error.status = status;
            throw error;
        };

        // 2. Authenticate user

        const auth = await authForCompany(
            req,
            res,
            companyId
        );

        if (!auth) return;

        const { userId } = auth;

        // 3. Start transaction

        client = await pool.connect();

        await client.query("BEGIN");

        // 4. Fetch booking

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [
            bookingId,
            companyId
        ]);

        if (!found.rowCount) {
            fail(404, "Booking not found");
        }

        const booking = found.rows[0];

        // 5. Validate role

        if (!(await hasExchangeRole(
            client,
            userId,
            companyId,
            booking.branch_id,
            ALLOCATE_ROLES
        ))) {
            fail(403, "Manager or admin access required");
        }

        // 6. Prevent duplicate approval

        if (
            booking.allocation_status === "approved" ||
            booking.allocation_approved_at
        ) {
            fail(409, "Allocation is already approved");
        }

        // 7. Validate delivery status

        if (booking.delivered_at) {
            fail(409, "Booking is already delivered");
        }

        // 8. Validate bike allocation

        if (
            booking.allocation_status !== "allocated" ||
            !booking.allocated_at ||
            !booking.chassis_no
        ) {
            fail(409, "Bike allocation is required");
        }

        // 9. Validate handover scheduling

        if (
            booking.stage !== "handover_scheduled" ||
            !booking.handover_scheduled_at
        ) {
            fail(409, "Schedule handover before final approval");
        }

        // 10. Validate exchange approval

        if (
            booking.exchange &&
            booking.exchange_status !== "approved"
        ) {
            fail(409, "Exchange approval is pending");
        }

        // 11. Fetch completed payments

        const paymentResult = await client.query(`
            SELECT COALESCE(SUM(amount), 0) AS total_paid
            FROM ${DB_SCHEMA}.receipts
            WHERE company_id = $1
            AND booking_id = $2
            AND status = 'posted'
        `, [
            companyId,
            bookingId
        ]);

        const totalPaid = toPaise(
            paymentResult.rows[0].total_paid
        );

        const totalAmount = toPaise(booking.total);

        // 12. Validate cash payment

        if (booking.payment_type === "cash") {

            if (totalPaid < totalAmount) {
                fail(
                    409,
                    "Full cash payment is required before final approval"
                );
            }
        }

        // 13. Validate finance payment

        // 13. Validate finance payment

else if (booking.payment_type === "finance") {

    const financedAmount = toPaise(
        booking.financed || 0
    );

    const requiredDownPayment = Math.max(
        0,
        totalAmount - financedAmount
    );

    if (totalPaid < requiredDownPayment) {
        fail(
            409,
            "Finance down payment is incomplete"
        );
    }
}

else {
    fail(409, "Invalid booking payment type");
}
        // 14. Update allocation approval

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET allocation_status = 'approved',
                allocation_approved_at = NOW(),
                allocation_approved_by = $1,
                stage = 'allocation_approved',
                payment_due_at = NULL,
                updated_at = NOW()

            WHERE id = $2
            AND company_id = $3

            RETURNING
                id,
                company_id,
                customer_id,
                branch_id,
                payment_type,
                chassis_no,
                stage,
                allocation_status,
                allocation_approved_at,
                allocation_approved_by,
                handover_scheduled_at,
                delivery_required_at,
                payment_due_at,
                updated_at
        `, [
            userId,
            bookingId,
            companyId
        ]);

        // 15. Create booking event

            // Create pending gate pass after final allocation approval

await client.query(`
    INSERT INTO ${DB_SCHEMA}.vehicle_gate_passes (
        company_id,
        branch_id,
        booking_id,
        customer_id,
        status,
        source,
        created_by
    )
    VALUES ($1, $2, $3, $4, 'pending', $5, $6)

    ON CONFLICT (company_id, booking_id)
    DO NOTHING
`, [
    companyId,
    booking.branch_id,
    bookingId,
    booking.customer_id,
    "allocation_approval",
    userId
]);




        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )
            VALUES (
                $1,
                $2,
                $3,
                'allocation_approved',
                $4,
                $5
            )
        `, [
            companyId,
            bookingId,
            booking.stage,
            userId,
            JSON.stringify({
                action: "allocation_approved",
                payment_type: booking.payment_type,
                chassis_no: booking.chassis_no,
                total_paid: toAmount(totalPaid),
                total_amount: toAmount(totalAmount)
            })
        ]);

        // 16. Commit transaction

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Final allocation approved successfully",
            data: {
                ...updated.rows[0],
                total_paid: toAmount(totalPaid)
            }
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        console.error("Allocation approval error:", error);

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to approve allocation"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});



// ========================================
// PATCH /api/bookings/:booking_id/release-allocation
// ========================================

router.patch("/:booking_id/release-allocation", async (req, res) => {

    let client;

    try {

        // 1. Extract request details

        const bookingId = Number(req.params.booking_id);

        const {
            company_id,
            allocation_release_reason
        } = req.body || {};

        const companyId = Number(company_id);

        // 2. Validate IDs

        if (
            !isValidId(bookingId) ||
            !isValidId(companyId)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        // 3. Validate release reason

        if (
            typeof allocation_release_reason !== "string" ||
            !allocation_release_reason.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Allocation release reason is required"
            });
        }

        const releaseReason =
            allocation_release_reason.trim();

        const fail = (status, message) => {
            const error = new Error(message);
            error.status = status;
            throw error;
        };

        // 4. Authenticate user

        const auth = await authForCompany(
            req,
            res,
            companyId
        );

        if (!auth) return;

        const { userId } = auth;

        // 5. Start transaction

        client = await pool.connect();

        await client.query("BEGIN");

        // 6. Fetch and lock booking

        const found = await client.query(`
            SELECT *,
                payment_due_at <= NOW() AS is_overdue
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [
            bookingId,
            companyId
        ]);

        if (!found.rowCount) {
            fail(404, "Booking not found");
        }

        const booking = found.rows[0];

        // 7. Validate manager or admin access

        if (!(await hasExchangeRole(
            client,
            userId,
            companyId,
            booking.branch_id,
            ALLOCATE_ROLES
        ))) {
            fail(
                403,
                "Manager or admin access required"
            );
        }

        // 8. Prevent release of delivered bookings

        if (
            booking.delivered_at ||
            booking.stage === "delivered"
        ) {
            fail(409, "Delivered booking cannot be released");
        }

        // 9. Prevent release of approved allocations

        if (
            booking.allocation_status === "approved" ||
            booking.allocation_approved_at
        ) {
            fail(
                409,
                "Approved allocation cannot be released"
            );
        }

        // 10. Validate allocation status

        if (
            !["allocated", "expired"].includes(
                booking.allocation_status
            ) ||
            !booking.allocated_at ||
            !booking.chassis_no
        ) {
            fail(
                409,
                "Booking does not have an active allocation"
            );
        }

        // 11. Validate payment type

        if (booking.payment_type !== "cash") {
            fail(
                409,
                "Overdue allocation release is applicable only to cash bookings"
            );
        }

        // 12. Validate payment deadline

        if (!booking.payment_due_at) {
            fail(
                409,
                "Payment deadline is not available"
            );
        }

        if (!booking.is_overdue) {
            fail(
                409,
                "Payment deadline has not expired yet"
            );
        }

        // 13. Calculate customer payments

        const paymentResult = await client.query(`
            SELECT
                COALESCE(
                    SUM(amount) FILTER (
                        WHERE status = 'posted'
                    ), 0
                ) AS total_paid,
                COUNT(*) FILTER (
                    WHERE status = 'queued'
                ) AS queued_count
            FROM ${DB_SCHEMA}.receipts
            WHERE company_id = $1
            AND booking_id = $2
        `, [
            companyId,
            bookingId
        ]);

        // Prevent release while payment is being processed

        if (Number(paymentResult.rows[0].queued_count) > 0) {
            fail(
                409,
                "Payment processing is pending. Verify receipts before release"
            );
        }

        const totalPaid = toPaise(
            paymentResult.rows[0].total_paid
        );

        const totalAmount = toPaise(
            booking.total
        );

        const remainingAmount =
            totalAmount - totalPaid;

        // 14. Prevent release of fully paid bookings

        if (remainingAmount <= 0) {
            fail(
                409,
                "Full payment is completed. Allocation cannot be released"
            );
        }

        // 15. Determine booking stage after release

        const bookingAmount = toPaise(
            booking.booking_amount
        );

        const nextStage =
            totalPaid >= bookingAmount && totalPaid > 0
                ? "booking_paid"
                : "booked";

        // 16. Preserve previous vehicle details

        const releasedVehicle = {
            chassis_no: booking.chassis_no,
            key_no: booking.key_no,
            batch_no: booking.batch_no
        };

        // 17. Release vehicle allocation

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET stage = $1,

                allocation_status = 'released',

                chassis_no = NULL,

                key_no = NULL,

                batch_no = NULL,

                engine_no = NULL,

                battery_no = NULL,

                allocated_at = NULL,

                allocated_by = NULL,

                payment_due_at = NULL,

                handover_scheduled_at = NULL,

                handover_scheduled_by = NULL,

                handover_remarks = NULL,

                allocation_released_at = NOW(),

                allocation_released_by = $2,

                allocation_release_reason = $3,

                updated_at = NOW()

            WHERE id = $4

            AND company_id = $5

            RETURNING *
        `, [
            nextStage,
            userId,
            releaseReason,
            bookingId,
            companyId
        ]);

        // 18. Record booking event

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )

            VALUES ($1, $2, $3, $4, $5, $6)
        `, [
            companyId,
            bookingId,
            booking.stage,
            nextStage,
            userId,
            JSON.stringify({
                action: "allocation_released",
                reason: releaseReason,
                released_vehicle: releasedVehicle,
                previous_payment_due_at:
                    booking.payment_due_at,
                previous_allocated_at:
                    booking.allocated_at,
                previous_allocated_by:
                    booking.allocated_by,
                previous_engine_no:
                    booking.engine_no,
                previous_battery_no:
                    booking.battery_no,
                previous_handover_scheduled_at:
                    booking.handover_scheduled_at,
                total_paid: toAmount(totalPaid),
                remaining_amount:
                    toAmount(remainingAmount)
            })
        ]);

        // 19. Commit transaction

        await client.query("COMMIT");

        // 20. Return success response

        return res.status(200).json({
            success: true,
            message: "Overdue bike allocation released successfully",
            data: {
                ...updated.rows[0],
                released_vehicle: releasedVehicle,
                total_paid: toAmount(totalPaid),
                remaining_amount:
                    toAmount(remainingAmount)
            }
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        console.error(
            "Release allocation error:",
            error
        );

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to release bike allocation"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});



// ========================================
// PATCH /api/bookings/:booking_id/deliver
// Accountant completes delivery once the gate pass is issued
// ========================================

router.patch("/:booking_id/deliver", async (req, res) => {

    let client;

    try {

        const bookingId = Number(req.params.booking_id);
        const company_id = Number((req.body || {}).company_id);

        if (!isValidId(bookingId) || !isValidId(company_id)) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        const auth = await authForCompany(req, res, company_id);
        if (!auth) return;
        const { userId } = auth;

        client = await pool.connect();
        await client.query("BEGIN");

        const found = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [bookingId, company_id]);

        if (!found.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        const booking = found.rows[0];

        if (!(await hasExchangeRole(
            client, userId, company_id, booking.branch_id, DELIVER_ROLES
        ))) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "Accountant access required to complete delivery"
            });
        }

        if (booking.stage === "delivered") {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: "Booking is already delivered"
            });
        }

        if (
            booking.stage !== "allocation_approved" ||
            booking.allocation_status !== "approved" ||
            !booking.allocation_approved_at
        ) {
            await client.query("ROLLBACK");

            return res.status(409).json({
            success: false,
            message: "Final allocation approval is required before delivery"
           });
       }

        const pass = await client.query(`
            SELECT status
            FROM ${DB_SCHEMA}.vehicle_gate_passes
            WHERE company_id = $1
            AND booking_id = $2
        `, [company_id, bookingId]);

        if (pass.rows[0]?.status !== "issued") {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message: "Issue the gate pass before completing delivery"
            });
        }

        const updated = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET stage = 'delivered',
                allocation_status = 'delivered',
                delivered_at = NOW(),
                delivered_by = $1,
                updated_at = NOW()

            WHERE id = $2
            AND company_id = $3

            RETURNING *
        `, [userId, bookingId, company_id]);

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id, booking_id, from_stage, to_stage, by_user, note
            )
           VALUES ($1, $2, $3, 'delivered', $4, $5)
`, [
    company_id,
    bookingId,
    booking.stage,
    userId,
    "Delivery completed"
]);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Delivery completed",
            data: updated.rows[0]
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        console.error("Deliver booking error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to complete delivery"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});



// ========================================
// GET /api/bookings/monthly-delivery-tracker
// ========================================

router.get("/monthly-delivery-tracker", async (req, res) => {

    try {

        // 1. Extract query parameters

        const company_id = Number(req.query.company_id);
        const month = Number(req.query.month);
        const year = Number(req.query.year);

        const branch_id = req.query.branch_id !== undefined
            ? Number(req.query.branch_id)
            : null;

        const executive_user_id =
            req.query.executive_user_id !== undefined
                ? Number(req.query.executive_user_id)
                : null;

        // 2. Validate parameters

        if (!isValidId(company_id)) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        if (
            !Number.isInteger(month) ||
            month < 1 ||
            month > 12
        ) {
            return res.status(400).json({
                success: false,
                message: "Month must be between 1 and 12"
            });
        }

        if (
            !Number.isInteger(year) ||
            year < 2000 ||
            year > 2100
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid year is required"
            });
        }

        if (
            branch_id !== null &&
            !isValidId(branch_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid branch_id"
            });
        }

        if (
            executive_user_id !== null &&
            !isValidId(executive_user_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid executive_user_id"
            });
        }

        // 3. Authenticate user

        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 4. Validate company access

        if (!(await assertCompanyAccess(
            req,
            res,
            company_id
        ))) {
            return;
        }

        // 5. Calculate month boundaries in IST

        const startDate =
            `${year}-${String(month).padStart(2, "0")}-01`;

        const nextMonth = month === 12
            ? 1
            : month + 1;

        const nextYear = month === 12
            ? year + 1
            : year;

        const endDate =
            `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;

        const startAt =
            `${startDate}T00:00:00+05:30`;

        const endAt =
            `${endDate}T00:00:00+05:30`;

        // 6. Prepare company and optional filters

        const params = [
            company_id,
            startAt,
            endAt
        ];

        const conditions = [
            "b.company_id = $1"
        ];

        if (branch_id !== null) {

            params.push(branch_id);

            conditions.push(
                `b.branch_id = $${params.length}`
            );
        }

        if (executive_user_id !== null) {

            params.push(executive_user_id);

            conditions.push(
                `b.executive_user_id = $${params.length}`
            );
        }

        const whereClause =
            conditions.join(" AND ");

        // 7. Common monthly tracking dataset

        const trackerQuery = `
            WITH tracker AS (

                SELECT

                    b.id AS booking_id,
                    b.company_id,
                    b.branch_id,
                    b.customer_id,
                    b.model_id,
                    b.executive_user_id,

                    c.name AS customer_name,
                    c.mobile,

                    vm.name AS vehicle_model,

                    NULLIF(
                        TRIM(
                            CONCAT_WS(
                                ' ',
                                eu.first_name,
                                eu.last_name
                            )
                        ),
                        ''
                    ) AS executive_name,

                    b.colour,
                    b.payment_type,
                    b.total,
                    b.stage,
                    b.allocation_status,

                    b.chassis_no,
                    b.key_no,
                    b.batch_no,

                    b.created_at,
                    b.allocated_at,
                    b.handover_scheduled_at,
                    b.delivery_required_at,
                    b.allocation_approved_at,
                    b.delivered_at,
                    b.delivered_by,

                    (
                        b.created_at >= $2::timestamptz
                        AND b.created_at < $3::timestamptz
                    ) AS booked_this_month,

                    (
                        b.stage = 'delivered'
                        AND b.delivered_at >= $2::timestamptz
                        AND b.delivered_at < $3::timestamptz
                    ) IS TRUE AS delivered_this_month,

                    (
                        b.delivered_at IS NULL
                        AND b.stage <> 'delivered'
                        AND b.handover_scheduled_at >= $2::timestamptz
                        AND b.handover_scheduled_at < $3::timestamptz
                        AND b.allocation_status IN (
                            'allocated',
                            'approved'
                        )
                    ) IS TRUE AS scheduled_this_month

                FROM ${DB_SCHEMA}.bookings b

                LEFT JOIN ${DB_SCHEMA}.customers c
                    ON c.id = b.customer_id
                    AND c.company_id = b.company_id

                LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
                    ON vm.id = b.model_id
                    AND vm.company_id = b.company_id

                LEFT JOIN ${DB_SCHEMA}.users eu
                    ON eu.id = b.executive_user_id

                WHERE ${whereClause}
            ),

            monthly AS (

                SELECT *
                FROM tracker

                WHERE booked_this_month
                   OR delivered_this_month
                   OR scheduled_this_month
            )
        `;

        // 8. Common summary calculations

        const summaryColumns = `

            COUNT(*) FILTER (
                WHERE booked_this_month
            )::int AS total_bookings,

            COUNT(*) FILTER (
                WHERE delivered_this_month
            )::int AS total_delivered,

            COUNT(*) FILTER (
                WHERE booked_this_month
                AND delivered_this_month
            )::int AS monthly_bookings_delivered,

            COUNT(*) FILTER (
                WHERE booked_this_month
                AND delivered_at IS NULL
                AND stage <> 'delivered'
            )::int AS pending_deliveries,

            COUNT(*) FILTER (
                WHERE scheduled_this_month
            )::int AS scheduled_handovers,

            COUNT(*) FILTER (
                WHERE scheduled_this_month
                AND handover_scheduled_at >= NOW()
            )::int AS upcoming_handovers,

            COUNT(*) FILTER (
                WHERE scheduled_this_month
                AND handover_scheduled_at < NOW()
            )::int AS overdue_handovers,

            COUNT(*) FILTER (
                WHERE booked_this_month
                AND payment_type = 'cash'
            )::int AS cash_bookings,

            COUNT(*) FILTER (
                WHERE booked_this_month
                AND payment_type = 'finance'
            )::int AS finance_bookings,

            COUNT(*) FILTER (
                WHERE delivered_this_month
                AND payment_type = 'cash'
            )::int AS cash_deliveries,

            COUNT(*) FILTER (
                WHERE delivered_this_month
                AND payment_type = 'finance'
            )::int AS finance_deliveries,

            COUNT(*) FILTER (
                WHERE booked_this_month
                AND allocation_status = 'expired'
            )::int AS expired_allocations,

            COUNT(*) FILTER (
                WHERE booked_this_month
                AND allocation_status = 'released'
            )::int AS released_allocations,

            COALESCE(
                SUM(total) FILTER (
                    WHERE booked_this_month
                ),
                0
            )::numeric(20, 2) AS total_booking_value,

            COALESCE(
                SUM(total) FILTER (
                    WHERE delivered_this_month
                ),
                0
            )::numeric(20, 2) AS total_delivery_value
        `;

        // 9. Fetch all tracker data in one query

        const result = await pool.query(`

            ${trackerQuery}

            SELECT

                (
                    SELECT ROW_TO_JSON(s)
                    FROM (
                        SELECT ${summaryColumns}
                        FROM monthly
                    ) s
                ) AS summary,

                (
                    SELECT COALESCE(
                        JSON_AGG(x ORDER BY x.branch_id),
                        '[]'::json
                    )

                    FROM (

                        SELECT
                            branch_id,
                            ${summaryColumns}

                        FROM monthly

                        GROUP BY branch_id

                    ) x
                ) AS branch_wise,

                (
                    SELECT COALESCE(
                        JSON_AGG(
                            x ORDER BY x.executive_user_id
                        ),
                        '[]'::json
                    )

                    FROM (

                        SELECT
                            executive_user_id,
                            executive_name,
                            ${summaryColumns}

                        FROM monthly

                        GROUP BY
                            executive_user_id,
                            executive_name

                    ) x
                ) AS executive_wise,

                (
                    SELECT COALESCE(
                        JSON_AGG(
                            x ORDER BY x.delivery_date
                        ),
                        '[]'::json
                    )

                    FROM (

                        SELECT

                            TO_CHAR(
                                delivered_at
                                    AT TIME ZONE 'Asia/Kolkata',
                                'YYYY-MM-DD'
                            ) AS delivery_date,

                            COUNT(*)::int AS total_delivered,

                            COUNT(*) FILTER (
                                WHERE payment_type = 'cash'
                            )::int AS cash_deliveries,

                            COUNT(*) FILTER (
                                WHERE payment_type = 'finance'
                            )::int AS finance_deliveries,

                            SUM(total)::numeric(20, 2)
                                AS delivery_value

                        FROM monthly

                        WHERE delivered_this_month

                        GROUP BY 1

                    ) x
                ) AS daily_deliveries,

                (
                    SELECT COALESCE(
                        JSON_AGG(
                            x ORDER BY x.delivered_at DESC
                        ),
                        '[]'::json
                    )

                    FROM (

                        SELECT
                            booking_id,
                            branch_id,
                            customer_id,
                            customer_name,
                            mobile,
                            model_id,
                            vehicle_model,
                            colour,
                            payment_type,
                            total,
                            executive_user_id,
                            executive_name,
                            chassis_no,
                            batch_no,
                            stage,
                            delivery_required_at,
                            delivered_at,
                            delivered_by

                        FROM monthly

                        WHERE delivered_this_month

                    ) x
                ) AS delivered_vehicles,

                (
                    SELECT COALESCE(
                        JSON_AGG(
                            x ORDER BY x.handover_scheduled_at
                        ),
                        '[]'::json
                    )

                    FROM (

                        SELECT
                            booking_id,
                            branch_id,
                            customer_id,
                            customer_name,
                            mobile,
                            vehicle_model,
                            colour,
                            payment_type,
                            total,
                            executive_user_id,
                            executive_name,
                            chassis_no,
                            stage,
                            allocation_status,
                            handover_scheduled_at,
                            delivery_required_at

                        FROM monthly

                        WHERE scheduled_this_month

                    ) x
                ) AS scheduled_vehicles

        `, params);

        const tracker = result.rows[0];

        const summary = tracker.summary;

        // 10. Calculate monthly booking completion rate

        const deliveryPercentage =
            summary.total_bookings > 0

                ? Number((
                    (
                        summary.monthly_bookings_delivered /
                        summary.total_bookings
                    ) * 100
                ).toFixed(2))

                : 0;

        // 11. Return monthly delivery tracker

        return res.status(200).json({

            success: true,

            message:
                "Monthly delivery tracker fetched successfully",

            data: {

                company_id,

                filters: {
                    month,
                    year,
                    branch_id,
                    executive_user_id
                },

                period: {
                    start_date: startDate,
                    end_date_exclusive: endDate,
                    timezone: "Asia/Kolkata"
                },

                summary: {
                    ...summary,
                    delivery_percentage: deliveryPercentage
                },

                branch_wise: tracker.branch_wise,

                executive_wise: tracker.executive_wise,

                daily_deliveries: tracker.daily_deliveries,

                delivered_vehicles: tracker.delivered_vehicles,

                scheduled_vehicles: tracker.scheduled_vehicles
            }
        });

    } catch (error) {

        console.error(
            "Monthly Delivery Tracker API error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch monthly delivery tracker"
        });
    }
});


// ========================================
// GET /api/bookings/:booking_id
// ========================================

router.get("/:booking_id", async (req, res) => {
    try {
        const booking_id = Number(req.params.booking_id);
        const company_id = Number(req.query.company_id);

        // 1. Validate IDs
        if (
            !isValidId(booking_id) ||
            !isValidId(company_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        // 2. Check authenticated user
        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 3. Check company access
        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 4. Fetch booking details
        const result = await pool.query(
            `
            ${bookingDetailsQuery}

            WHERE b.id = $1
            AND b.company_id = $2
            `,
            [booking_id, company_id]
        );

        // 5. Check booking exists
        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        // 6. Return response
        return res.status(200).json({
            success: true,
            message: "Booking details fetched successfully",
            data: result.rows[0]
        });

    } catch (error) {

        console.error(
            "GET Booking Details API error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch booking details"
        });
    }
});



// ========================================
// GET /api/bookings/:booking_id/progress
// ========================================


// ========================================
// GET /api/bookings/:booking_id/progress
// ========================================

router.get("/:booking_id/progress", async (req, res) => {

    try {

        // 1. Extract and validate IDs

        const booking_id = Number(req.params.booking_id);
        const company_id = Number(req.query.company_id);

        if (
            !isValidId(booking_id) ||
            !isValidId(company_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        // 2. Authenticate user

        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 3. Validate company access

        if (!(await assertCompanyAccess(
            req,
            res,
            company_id
        ))) {
            return;
        }

        // 4. Fetch booking details

        const result = await pool.query(`
            ${bookingDetailsQuery}

            WHERE b.id = $1
            AND b.company_id = $2
        `, [
            booking_id,
            company_id
        ]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        const booking = result.rows[0];

        // 5. Fetch customer payment details

        const paymentResult = await pool.query(`
            SELECT
                COALESCE(
                    SUM(amount) FILTER (
                        WHERE status = 'posted'
                    ), 0
                ) AS total_paid,

                COALESCE(
                    SUM(amount) FILTER (
                        WHERE status = 'queued'
                    ), 0
                ) AS pending_payment,

                COUNT(*) FILTER (
                    WHERE status = 'posted'
                ) AS receipt_count

            FROM ${DB_SCHEMA}.receipts

            WHERE company_id = $1
            AND booking_id = $2
        `, [
            company_id,
            booking_id
        ]);

        const payment = paymentResult.rows[0];

        // Convert amounts to paise for accurate comparison

        const toMinorUnits = (value) =>
            Math.round(Number(value || 0) * 100);

        const formatAmount = (value) =>
            (value / 100).toFixed(2);

        const totalAmount = toMinorUnits(
            booking.total
        );

        const bookingAmount = toMinorUnits(
            booking.booking_amount
        );

        const totalPaid = toMinorUnits(
            payment.total_paid
        );

        const financedAmount = toMinorUnits(
            booking.financed
        );

        const pendingPayment = toMinorUnits(
            payment.pending_payment
        );

        const isFinance =
            booking.payment_type === "finance";

        // Finance customers pay the non-financed amount

        const requiredPayment = isFinance
            ? Math.max(0, totalAmount - financedAmount)
            : totalAmount;

        const remainingAmount = Math.max(
            0,
            requiredPayment - totalPaid
        );

        const bookingPaid =
            totalPaid >= bookingAmount;

        const fullPaymentCompleted =
            totalPaid >= requiredPayment;

        // 6. Validate finance DO

        const doReceived = Boolean(
            booking.do_number &&
            booking.do_received_at
        );

        const paymentCompleted = fullPaymentCompleted;

        // 7. Fetch gate pass details

        const gatePassResult = await pool.query(`
            SELECT
                id,
                status,
                gate_pass_no,
                issued_at,
                issued_by

            FROM ${DB_SCHEMA}.vehicle_gate_passes

            WHERE company_id = $1
            AND booking_id = $2
        `, [
            company_id,
            booking_id
        ]);

        const gatePass =
            gatePassResult.rows[0] || null;

        const gatePassIssued = Boolean(
            gatePass &&
            gatePass.status === "issued" &&
            gatePass.gate_pass_no &&
            gatePass.issued_at
        );

        // 8. Calculate allocation status

        const allocationStatus =
            booking.allocation_status || "pending";

        const isExpired =
            allocationStatus === "expired";

        const isReleased =
            allocationStatus === "released";

        const isDelivered = Boolean(
            booking.stage === "delivered" &&
            booking.delivered_at
        );

        const isAllocated = Boolean(
            booking.chassis_no &&
            booking.allocated_at &&
            [
                "allocated",
                "approved",
                "delivered"
            ].includes(allocationStatus)
        );

        const handoverScheduled = Boolean(
            isAllocated &&
            booking.handover_scheduled_at
        );

        const allocationApproved = Boolean(
            booking.allocation_approved_at &&
            [
                "approved",
                "delivered"
            ].includes(allocationStatus)
        );

        const isOverdue = Boolean(
            booking.payment_type === "cash" &&
            booking.payment_due_at &&
            new Date(booking.payment_due_at).getTime()
                <= Date.now() &&
            remainingAmount > 0 &&
            !isDelivered &&
            !allocationApproved &&
            !isReleased
        );

        // 9. Define progress milestones

        const stages = [

            {
                key: "booked",
                label: "Customer Onboarding",
                weight: 10,
                completed: true
            },

            {
                key: "booking_paid",
                label: "Booking Payment",
                weight: 10,
                completed: bookingPaid
            },

            {
                key: "allocated",
                label: "Manager Bike Allocation",
                weight: 20,
                completed: isAllocated
            },

            {
                key: "handover_scheduled",
                label: "Handover Scheduling",
                weight: 10,
                completed: handoverScheduled
            },

            {
    key: "payment_completed",

    label: isFinance
        ? "Finance Down Payment"
        : "Full Cash Payment",

    weight: 10,
    completed: paymentCompleted
},

            {
                key: "allocation_approved",
                label: "Final Allocation Approval",
                weight: 15,
                completed: allocationApproved
            },

            {
                key: "gate_pass_issued",
                label: "Gate Pass Issuance",
                weight: 15,
                completed: gatePassIssued
            },

            {
                key: "delivered",
                label: "Vehicle Delivery",
                weight: 10,
                completed: isDelivered
            }
        ];

        // 10. Calculate progress percentage

        const progressPercentage = stages.reduce(
            (total, stage) =>
                total + (
                    stage.completed
                        ? stage.weight
                        : 0
                ),
            0
        );

        const completedStages = stages.filter(
            stage => stage.completed
        ).length;

        const nextStageIndex = stages.findIndex(
            stage => !stage.completed
        );

        let cumulativePercentage = 0;

        const progressStages = stages.map(
            (stage, index) => {

                cumulativePercentage += stage.weight;

                let status = stage.completed
                    ? "completed"
                    : index === nextStageIndex
                        ? "in_progress"
                        : "pending";

                if (stage.key === "allocated") {

                    if (isExpired) {
                        status = "expired";
                    }

                    if (isReleased) {
                        status = "released";
                    }
                }

                return {
                    stage: stage.key,
                    label: stage.label,
                    percentage: cumulativePercentage,
                    weight: stage.weight,
                    completed: stage.completed,
                    status
                };
            }
        );

        // 11. Determine current workflow status

        let workflowStatus = booking.stage;

        if (isDelivered) {
            workflowStatus = "delivered";
        } else if (isExpired) {
            workflowStatus = "allocation_expired";
        } else if (isReleased) {
            workflowStatus = "allocation_released";
        } else if (gatePassIssued) {
            workflowStatus = "gate_pass_issued";
        } else if (allocationApproved) {
            workflowStatus = "allocation_approved";
        } else if (handoverScheduled) {
            workflowStatus = "handover_scheduled";
        }

        // 12. Determine next required action

        let nextAction = null;

        if (isDelivered) {

            nextAction = null;

        } else if (isExpired) {

            nextAction =
                "Manager must review expired allocation";

        } else if (isReleased) {

            nextAction =
                "Booking awaiting bike reallocation";

        } else if (isOverdue) {

            nextAction =
                "Overdue payment requires manager review";

        } else if (!bookingPaid) {

            nextAction =
                "Complete booking payment";

        } else if (isFinance && !paymentCompleted) {

    nextAction =
        "Complete finance down payment";

        } else if (!isAllocated) {

            nextAction =
                "Manager bike allocation required";

        } else if (!handoverScheduled) {

            nextAction =
                "Schedule vehicle handover";

        } else if (!paymentCompleted) {

            nextAction =
                "Complete remaining payment";

        } else if (!allocationApproved) {

            nextAction =
                "Final allocation approval required";

        } else if (!gatePassIssued) {

            nextAction =
                "Issue vehicle gate pass";

        } else {

            nextAction =
                "Complete vehicle delivery";
        }

        // 13. Fetch booking history

        const history = await pool.query(`
            SELECT
                id,
                from_stage,
                to_stage,
                by_user,
                note,
                created_at

            FROM ${DB_SCHEMA}.booking_events

            WHERE company_id = $1
            AND booking_id = $2

            ORDER BY id ASC
        `, [
            company_id,
            booking_id
        ]);

        // 14. Return progress response

        return res.status(200).json({

            success: true,

            message:
                "Booking progress fetched successfully",

            data: {

                booking_id: booking.id,
                company_id: booking.company_id,
                branch_id: booking.branch_id,

                customer_id: booking.customer_id,
                customer_name: booking.customer_name,
                mobile: booking.mobile,

                model_id: booking.model_id,
                vehicle_model: booking.vehicle_model,
                colour: booking.colour,

                payment_type: booking.payment_type,

                total_amount: booking.total,
                booking_amount: booking.booking_amount,
                advance: booking.advance,
                financed: booking.financed,

                current_stage: booking.stage,

                workflow_status: workflowStatus,

                allocation_status: allocationStatus,

                progress_percentage: progressPercentage,

                completed_stages: completedStages,

                total_stages: stages.length,

                next_action: nextAction,

                stages: progressStages,

                payment: {

                    total_amount:
                        formatAmount(totalAmount),

                    required_customer_payment:
                        formatAmount(requiredPayment),

                    total_paid:
                        formatAmount(totalPaid),

                    remaining_amount:
                        formatAmount(remainingAmount),

                    pending_payment:
                        formatAmount(pendingPayment),

                    receipt_count:
                        Number(payment.receipt_count),

                    booking_paid: bookingPaid,

                    payment_completed:
                        fullPaymentCompleted,

                    payment_due_at:
                        booking.payment_due_at,

                    is_overdue: isOverdue
                },

                finance: isFinance
                    ? {
                        finance_scheme_id:
                            booking.finance_scheme_id,

                        financed_amount:
                            formatAmount(financedAmount),

                        down_payment_required:
                            formatAmount(requiredPayment),

                        down_payment_completed:
                            fullPaymentCompleted,

                        do_number: booking.do_number,

                        do_received: doReceived,

                        do_received_at:
                            booking.do_received_at,

                        do_received_by:
                            booking.do_received_by,

                        finance_ready: fullPaymentCompleted && doReceived
                    }
                    : null,

                allocation: {

                    status: allocationStatus,

                    chassis_no: booking.chassis_no,
                    engine_no: booking.engine_no,
                    battery_no: booking.battery_no,
                    key_no: booking.key_no,
                    batch_no: booking.batch_no,

                    allocated_at: booking.allocated_at,
                    allocated_by: booking.allocated_by,

                    payment_due_at:
                        booking.payment_due_at,

                    is_expired: isExpired,
                    is_released: isReleased,

                    released_at:
                        booking.allocation_released_at,

                    released_by:
                        booking.allocation_released_by,

                    release_reason:
                        booking.allocation_release_reason
                },

                handover: {

                    scheduled: handoverScheduled,

                    scheduled_at:
                        booking.handover_scheduled_at,

                    delivery_required_at:
                        booking.delivery_required_at,

                    scheduled_by:
                        booking.handover_scheduled_by,

                    remarks:
                        booking.handover_remarks
                },

                allocation_approval: {

                    approved: allocationApproved,

                    approved_at:
                        booking.allocation_approved_at,

                    approved_by:
                        booking.allocation_approved_by
                },

                gate_pass: {

                    id: gatePass?.id || null,

                    status:
                        gatePass?.status || "not_created",

                    issued: gatePassIssued,

                    gate_pass_no:
                        gatePass?.gate_pass_no || null,

                    issued_at:
                        gatePass?.issued_at || null,

                    issued_by:
                        gatePass?.issued_by || null
                },

                delivery: {

                    delivered: isDelivered,

                    delivered_at:
                        booking.delivered_at,

                    delivered_by:
                        booking.delivered_by
                },

                history: history.rows
            }
        });

    } catch (error) {

        console.error(
            "GET Booking Progress API error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch booking progress"
        });
    }
});



// ========================================
// PATCH /api/bookings/:booking_id/exchange-approval
// ========================================

router.patch("/:booking_id/exchange-approval", async (req, res) => {

    let client;

    try {

        const bookingId = Number(req.params.booking_id);

        const {
            company_id,
            status,
            broker_id,
            remarks
        } = req.body || {};

        // 1. Validate IDs

        if (
            !isValidId(bookingId) ||
            !isValidId(company_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        // 2. Validate approval status

        if (!["approved", "rejected"].includes(status)) {
            return res.status(400).json({
                success: false,
                message: "Status must be approved or rejected"
            });
        }

        if (
            remarks != null &&
            typeof remarks !== "string"
        ) {
            return res.status(400).json({
                success: false,
                message: "Remarks must be a string"
            });
        }

        // 3. Broker required for approval

        if (
            status === "approved" &&
            !isValidId(broker_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid broker_id is required for approval"
            });
        }

        // 4. Remarks required for rejection

        if (
            status === "rejected" &&
            !remarks?.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Rejection remarks are required"
            });
        }

        // 5. Authentication

        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 6. Start transaction

        client = await pool.connect();

        await client.query("BEGIN");

        // 7. Fetch and lock booking

        const bookingResult = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings

            WHERE id = $1
            AND company_id = $2

            FOR UPDATE
        `, [bookingId, company_id]);

        if (!bookingResult.rowCount) {

            await client.query("ROLLBACK");

            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        const booking = bookingResult.rows[0];

        // 8. Check manager/admin permission

        const allowed = await hasExchangeRole(
            client,
            userId,
            company_id,
            booking.branch_id,
            ["admin", "manager"]
        );

        if (!allowed) {

            await client.query("ROLLBACK");

            return res.status(403).json({
                success: false,
                message: "Manager or admin access required"
            });
        }

        // 9. Check exchange eligibility

        if (!booking.exchange) {

            await client.query("ROLLBACK");

            return res.status(400).json({
                success: false,
                message: "This booking does not have an exchange bike"
            });
        }

        if (booking.exchange_status !== "pending") {

            await client.query("ROLLBACK");

            return res.status(409).json({
                success: false,
                message: "Only pending exchanges can be reviewed"
            });
        }

        // 10. Validate broker

        let selectedBrokerId = null;

        if (status === "approved") {

            const brokerResult = await client.query(`
                SELECT id
                FROM ${DB_SCHEMA}.brokers

                WHERE id = $1
                AND company_id = $2
                AND is_active = true

                FOR SHARE
            `, [broker_id, company_id]);

            if (!brokerResult.rowCount) {

                await client.query("ROLLBACK");

                return res.status(400).json({
                    success: false,
                    message: "Invalid or inactive broker"
                });
            }

            selectedBrokerId = broker_id;
        }

        // 11. Update exchange approval

        const result = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET exchange_status = $1,
                broker_id = $2,
                exchange_reviewed_by = $3,
                exchange_reviewed_at = NOW(),
                exchange_remarks = $4,
                updated_at = NOW()

            WHERE id = $5
            AND company_id = $6

            RETURNING *
        `, [
            status,
            selectedBrokerId,
            userId,
            remarks?.trim() || null,
            bookingId,
            company_id
        ]);

        // 12. Save booking history

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )

            VALUES ($1, $2, $3, $3, $4, $5)
        `, [
            company_id,
            bookingId,
            booking.stage,
            userId,
            JSON.stringify({
                action: "exchange_review",
                previous_status: booking.exchange_status,
                new_status: status,
                exchange_amount: booking.exchange_amount,
                broker_id: selectedBrokerId,
                remarks: remarks?.trim() || null
            })
        ]);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: `Exchange ${status} successfully`,
            data: result.rows[0]
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        console.error("Exchange approval error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to review exchange"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});


// ========================================
// PATCH /api/bookings/:booking_id/exchange-revision
// ========================================

router.patch("/:booking_id/exchange-revision", async (req, res) => {

    let client;

    try {

        const bookingId = Number(req.params.booking_id);

        const {
            company_id,
            exchange_amount,
            remarks
        } = req.body || {};

        // 1. Validate IDs

        if (
            !isValidId(bookingId) ||
            !isValidId(company_id)
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid booking_id and company_id are required"
            });
        }

        // 2. Validate revised amount

        const exchangePaise = toPaise(exchange_amount);

        if (exchangePaise <= 0) {
            return res.status(400).json({
                success: false,
                message: "Exchange amount must be greater than zero"
            });
        }

        if (
            typeof remarks !== "string" ||
            !remarks.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Revision remarks are required"
            });
        }

        // 3. Authentication

        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        if (!(await assertCompanyAccess(
            req, res, company_id
        ))) {
            return;
        }

        // 4. Start transaction

        client = await pool.connect();

        await client.query("BEGIN");

        // 5. Fetch booking

        const bookingResult = await client.query(`
            SELECT *
            FROM ${DB_SCHEMA}.bookings

            WHERE id = $1
            AND company_id = $2

            FOR UPDATE
        `, [bookingId, company_id]);

        if (!bookingResult.rowCount) {

            await client.query("ROLLBACK");

            return res.status(404).json({
                success: false,
                message: "Booking not found"
            });
        }

        const booking = bookingResult.rows[0];

        // 6. Check salesman role

        const allowed = await hasExchangeRole(
            client,
            userId,
            company_id,
            booking.branch_id,
            ["admin", "salesman"]
        );

        if (!allowed) {

            await client.query("ROLLBACK");

            return res.status(403).json({
                success: false,
                message: "Salesman or admin access required"
            });
        }

        // 7. Only assigned salesman can revise

        if (
            Number(booking.executive_user_id) !==
            Number(userId)
        ) {

            await client.query("ROLLBACK");

            return res.status(403).json({
                success: false,
                message: "Only the assigned salesman can revise this exchange"
            });
        }

        // 8. Validate exchange status

        if (!booking.exchange) {

            await client.query("ROLLBACK");

            return res.status(400).json({
                success: false,
                message: "No exchange bike found"
            });
        }

        if (booking.exchange_status !== "rejected") {

            await client.query("ROLLBACK");

            return res.status(409).json({
                success: false,
                message: "Only rejected exchanges can be revised"
            });
        }

        // 9. Prevent same amount revision

        const previousPaise = toPaise(
            booking.exchange_amount
        );

        if (previousPaise === exchangePaise) {

            await client.query("ROLLBACK");

            return res.status(400).json({
                success: false,
                message: "Revised amount must be different from previous amount"
            });
        }

        // 10. Update exchange amount and reset approval

        const result = await client.query(`
            UPDATE ${DB_SCHEMA}.bookings

            SET exchange_amount = $1,
                exchange_status = 'pending',
                broker_id = NULL,
                exchange_reviewed_by = NULL,
                exchange_reviewed_at = NULL,
                exchange_remarks = NULL,
                exchange_revised_by = $2,
                exchange_revised_at = NOW(),
                exchange_revision_count =
                    exchange_revision_count + 1,
                updated_at = NOW()

            WHERE id = $3
            AND company_id = $4

            RETURNING *
        `, [
            toAmount(exchangePaise),
            userId,
            bookingId,
            company_id
        ]);

        // 11. Save previous and revised amount in history

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.booking_events (
                company_id,
                booking_id,
                from_stage,
                to_stage,
                by_user,
                note
            )

            VALUES ($1, $2, $3, $3, $4, $5)
        `, [
            company_id,
            bookingId,
            booking.stage,
            userId,
            JSON.stringify({
                action: "exchange_revision",
                previous_status: "rejected",
                new_status: "pending",
                previous_amount: booking.exchange_amount,
                revised_amount: toAmount(exchangePaise),
                previous_rejection_remarks: booking.exchange_remarks,
                revision_remarks: remarks.trim()
            })
        ]);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Exchange revised and submitted for approval",
            data: result.rows[0]
        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        console.error("Exchange revision error:", error);

        return res.status(error.status === 400 ? 400 : 500).json({
            success: false,
            message: error.status === 400
                ? error.message
                : "Failed to revise exchange"
        });

    } finally {

        if (client) {
            client.release();
        }
    }
});


export default router;
