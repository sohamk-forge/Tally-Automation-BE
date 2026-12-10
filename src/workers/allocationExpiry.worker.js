
import cron from "node-cron";
import pool from "../db/index.js";

const DB_SCHEMA = "app_test";

// Check expired cash booking allocations
export async function expireOverdueAllocations() {

    let client;

    try {

        client = await pool.connect();

        await client.query("BEGIN");

        // 1. Find and lock overdue allocations

        const result = await client.query(`
            SELECT
                b.id,
                b.company_id,
                b.branch_id,
                b.stage,
                b.chassis_no,
                b.total,
                b.payment_due_at

            FROM ${DB_SCHEMA}.bookings b

            WHERE b.payment_type = 'cash'

            AND b.allocation_status = 'allocated'

            AND b.stage IN (
                'allocated',
                'handover_scheduled'
            )

            AND b.allocated_at IS NOT NULL

            AND b.chassis_no IS NOT NULL

            AND b.payment_due_at IS NOT NULL

            AND b.payment_due_at <= NOW()

            AND b.delivered_at IS NULL

            AND b.allocation_approved_at IS NULL

            ORDER BY b.payment_due_at, b.id

            LIMIT 100

            FOR UPDATE OF b SKIP LOCKED
        `);

        let expiredCount = 0;

        // 2. Process each overdue booking

        for (const booking of result.rows) {

            // 3. Verify customer payments

            const payment = await client.query(`
                SELECT
                    COALESCE(
                        SUM(amount) FILTER (
                            WHERE status = 'posted'
                        ), 0
                    ) AS total_paid,

                    COUNT(*) FILTER (
                        WHERE status = 'queued'
                    ) AS queued_count,

                    $3::numeric - COALESCE(
                        SUM(amount) FILTER (
                            WHERE status = 'posted'
                        ), 0
                    ) AS remaining_amount

                FROM ${DB_SCHEMA}.receipts

                WHERE company_id = $1

                AND booking_id = $2
            `, [
                booking.company_id,
                booking.id,
                booking.total
            ]);

            const {
                total_paid,
                remaining_amount,
                queued_count
            } = payment.rows[0];

            // Skip bookings with pending payment processing

            if (Number(queued_count) > 0) {
                continue;
            }

            // Skip fully paid bookings

            if (Number(remaining_amount) <= 0) {
                continue;
            }

            // 4. Mark allocation as expired

            await client.query(`
                UPDATE ${DB_SCHEMA}.bookings

                SET allocation_status = 'expired',

                    updated_at = NOW()

                WHERE id = $1

                AND company_id = $2
            `, [
                booking.id,
                booking.company_id
            ]);

            // 5. Create booking event

            await client.query(`
                INSERT INTO ${DB_SCHEMA}.booking_events (
                    company_id,
                    booking_id,
                    from_stage,
                    to_stage,
                    by_user,
                    note
                )

                VALUES ($1, $2, $3, $4, NULL, $5)
            `, [
                booking.company_id,
                booking.id,
                booking.stage,
                booking.stage,
                JSON.stringify({
                    action: "allocation_expired",
                    triggered_by: "system",
                    previous_allocation_status: "allocated",
                    allocation_status: "expired",
                    reason: "48-hour payment deadline expired",
                    chassis_no: booking.chassis_no,
                    payment_due_at: booking.payment_due_at,
                    total_paid,
                    remaining_amount
                })
            ]);

            expiredCount++;
        }

        // 6. Commit transaction

        await client.query("COMMIT");

        console.log(
            `[Allocation Expiry] ${expiredCount} booking(s) expired`
        );

        return expiredCount;

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        console.error(
            "[Allocation Expiry] Worker failed:",
            error.message
        );

        throw error;

    } finally {

        if (client) {
            client.release();
        }
    }
}

// Run every 5 minutes

if (process.env.ENABLE_ALLOCATION_EXPIRY === "true") {

    cron.schedule(
        "*/5 * * * *",
        async () => {
            try {
                await expireOverdueAllocations();
            } catch (error) {
                // Error already logged by worker
            }
        },
        {
            noOverlap: true
        }
    );

    console.log("[Allocation Expiry] Worker started");
}
