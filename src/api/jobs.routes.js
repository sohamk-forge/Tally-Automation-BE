import express from "express";
import pool from "../db/index.js";

import {
    resolveUserId
} from "../utils/resolveUserId.js";

import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

import {
    getAttendanceFreshness
} from "../services/attendanceFreshness.service.js";

const router = express.Router();
const DB_SCHEMA = "app_test";

const JOB_STATUSES = [
    "WAITING_ADVISOR",
    "INSPECTION",
    "QUOTE_SENT",
    "APPROVED",
    "ON_BAY",
    "WAITING_PAYMENT",
    "READY_FOR_DELIVERY",
    "COMPLETED"
];

const SERVICE_STAGE_DELAY_RULES = {
    WAITING_ADVISOR: {
        minutes: 30,
        reminder: "Assign service advisor"
    },
    INSPECTION: {
        minutes: 60,
        reminder: "Check with service advisor"
    },
    QUOTE_SENT: {
        minutes: 120,
        reminder: "Call customer"
    },
    APPROVED: {
        minutes: 30,
        reminder: "Allocate mechanic and service bay"
    },
    ON_BAY: {
        minutes: 120,
        reminder: "Check with bay"
    },
    WAITING_PAYMENT: {
        minutes: 30,
        reminder: "Remind cashier"
    },
    READY_FOR_DELIVERY: {
        minutes: 120,
        reminder: "Contact customer for vehicle collection"
    }
};

// Validate positive integer IDs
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

// GET /api/jobs
router.get("/", async (req, res) => {

    let client;

    try {

        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        const status = req.query.status ?? null;

        const limit = req.query.limit === undefined
            ? 100
            : parseId(req.query.limit);

        const offset =
            req.query.offset === undefined ||
            req.query.offset === "0"
                ? 0
                : parseId(req.query.offset);

        // 1. Validate company and branch
        if (!companyId || !branchId) {

            fail(
                400,
                "Valid company_id and branch_id are required"
            );

        }

        // 2. Validate job status filter
        if (
            status !== null &&
            !JOB_STATUSES.includes(status)
        ) {
            fail(400, "Invalid job status");
        }

        // 3. Validate pagination
        if (!limit || limit > 200 || offset === null) {

            fail(
                400,
                "Invalid pagination: limit must be 1-200 and offset must be non-negative"
            );

        }

        // 4. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        // 5. Check company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"
        );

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
                AND (
    r.key IN ('admin', 'manager')
    OR (
        r.key = 'cashier'
        AND $4::text = 'WAITING_PAYMENT'
    )
)
                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = $3
                )

            LIMIT 1

        `, [companyId, userId, branchId, status]);

        if (!access.rowCount) {

    fail(
        403,
        "Admin or manager access required for this branch. Cashiers can only view WAITING_PAYMENT jobs."
    );

}
        // 7. Validate branch
        const branch = await client.query(`

            SELECT id, name

            FROM ${DB_SCHEMA}.branches

            WHERE company_id = $1
                AND id = $2
                AND is_active = true

        `, [companyId, branchId]);

        if (!branch.rowCount) {
            fail(404, "Active company branch not found");
        }

        const filters = [
            companyId,
            branchId,
            status
        ];

        // 8. Get total matching job cards
        const count = await client.query(`

            SELECT COUNT(*)::integer AS total

            FROM ${DB_SCHEMA}.job_cards jc

            WHERE jc.company_id = $1
                AND jc.branch_id = $2
                AND (
                    $3::text IS NULL
                    OR jc.status = $3
                )

        `, filters);

        // FIFO for waiting vehicles
        const order = status === "WAITING_ADVISOR"
            ? "ASC"
            : "DESC";

        // 9. Fetch job card details
        const result = await client.query(`

            SELECT
                jc.*,

                a.name AS advisor_name,

                m.name AS mechanic_name,

                CASE
                    WHEN jc.status = 'WAITING_ADVISOR'

                    THEN GREATEST(
                        0,
                        FLOOR(
                            EXTRACT(
                                EPOCH FROM (
                                    NOW() - jc.entry_at
                                )
                            ) / 60
                        )
                    )::integer

                    ELSE NULL

               END AS waiting_minutes,

COALESCE(
    stage_event.at,
    CASE
        WHEN jc.status = 'WAITING_ADVISOR'
        THEN jc.entry_at
        ELSE NULL
    END
) AS stage_started_at,

CASE
    WHEN jc.status = 'COMPLETED'
        OR jc.exit_at IS NOT NULL
    THEN NULL

    WHEN stage_event.at IS NULL
        AND jc.status <> 'WAITING_ADVISOR'
    THEN NULL

    ELSE GREATEST(
        0,
        FLOOR(
            EXTRACT(
                EPOCH FROM (
                    NOW() - COALESCE(
                        stage_event.at,
                        jc.entry_at
                    )
                )
            ) / 60
        )
    )::integer

END AS stage_waiting_minutes

FROM ${DB_SCHEMA}.job_cards jc

            LEFT JOIN ${DB_SCHEMA}.employees a
                ON a.company_id = jc.company_id
                AND a.id = jc.advisor_id

           LEFT JOIN ${DB_SCHEMA}.employees m
    ON m.company_id = jc.company_id
    AND m.id = jc.mechanic_id

LEFT JOIN LATERAL (

    SELECT je.at

    FROM ${DB_SCHEMA}.job_events je

    WHERE je.company_id = jc.company_id
        AND je.job_id = jc.id
        AND je.to_status = jc.status
        AND je.from_status IS DISTINCT FROM je.to_status

    ORDER BY je.at DESC, je.id DESC

    LIMIT 1

) stage_event ON TRUE

WHERE jc.company_id = $1
                AND jc.branch_id = $2

                AND (
                    $3::text IS NULL
                    OR jc.status = $3
                )

            ORDER BY
                jc.entry_at ${order},
                jc.id ${order}

            LIMIT $4 OFFSET $5

        `, [
            ...filters,
            limit,
            offset
        ]);

        // Calculate stage-wise delay indicators
const jobsWithDelay = result.rows.map(job => {

    const rule = SERVICE_STAGE_DELAY_RULES[job.status];

    const waiting = job.stage_waiting_minutes;

    const hasTiming =
        Number.isInteger(waiting) &&
        waiting >= 0;

    const isDelayed = Boolean(
        rule &&
        hasTiming &&
        waiting >= rule.minutes
    );

    return {
        ...job,

        delay_threshold_minutes:
            rule?.minutes ?? null,

        is_delayed: isDelayed,

        delay_minutes:
            rule && hasTiming
                ? Math.max(0, waiting - rule.minutes)
                : null,

        reminder:
            isDelayed
                ? rule.reminder
                : null
    };
});

        await client.query("COMMIT");

        // 10. Return response
        return res.status(200).json({

            success: true,
            message: "Job cards fetched successfully",

            company_id: companyId,
            branch_id: branchId,
            branch_name: branch.rows[0].name,

            total: count.rows[0].total,
            limit,
            offset,

            data: jobsWithDelay

        });

    } catch (error) {

        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        if (!error.status) {
            console.error("[Job Cards]", error);
        }

        return res.status(error.status || 500).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to fetch job cards"

        });

    } finally {

        client?.release();

    }
});

// POST /api/jobs/:id/advisor
router.post("/:id/advisor", async (req, res) => {

    let client;

    try {

        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);
        const advisorId = parseId(req.body?.advisor_id);

        // 1. Validate request
        if (!jobId || !companyId || !branchId || !advisorId) {

            fail(
                400,
                "Valid job id, company_id, branch_id and advisor_id are required"
            );

        }

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // 4. Validate manager or admin access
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

        // 5. Coordinate with attendance synchronization
        const attendanceLock = await client.query(`

            SELECT pg_try_advisory_xact_lock(
                8241,
                $1::integer
            ) AS locked

        `, [companyId]);

        if (!attendanceLock.rows[0].locked) {

            fail(
                409,
                "Attendance synchronization or update is in progress. Please retry."
            );

        }

        // 6. Validate active branch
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

        // 7. Find and lock job card
        const jobResult = await client.query(`

            SELECT *

            FROM ${DB_SCHEMA}.job_cards

            WHERE company_id = $1
                AND branch_id = $2
                AND id = $3

            FOR UPDATE

        `, [companyId, branchId, jobId]);

        if (!jobResult.rowCount) {
            fail(404, "Job card not found");
        }

        const job = jobResult.rows[0];

        // 8. Validate current job status
        if (
            job.status !== "WAITING_ADVISOR" ||
            job.advisor_id !== null ||
            job.exit_at !== null
        ) {
            fail(
                409,
                "Job card is not waiting for advisor assignment"
            );
        }

        // 9. Validate advisor and attendance
        const advisorResult = await client.query(`

            SELECT
                e.id,
                e.name,
                a.source,
                a.is_manual_override

            FROM ${DB_SCHEMA}.employees e

            JOIN ${DB_SCHEMA}.employee_attendance a
                ON a.company_id = e.company_id
                AND a.employee_id = e.id

            JOIN ${DB_SCHEMA}.company_members cm
                ON cm.company_id = e.company_id
                AND cm.user_id = e.user_id

            WHERE e.company_id = $1
                AND e.branch_id = $2
                AND e.id = $3

                AND e.role = 'advisor'
                AND e.is_active = true
                AND e.mapping_status = 'mapped'
                AND cm.is_it_team = false

                AND a.attendance_date =
                    (NOW() AT TIME ZONE 'Asia/Kolkata')::date

                AND a.attendance_status = 'present'
                AND a.is_present = true

            FOR SHARE OF e, a, cm

        `, [companyId, branchId, advisorId]);

        if (!advisorResult.rowCount) {

            fail(
                409,
                "Advisor must be active, mapped and present in this branch"
            );

        }

        const advisor = advisorResult.rows[0];

        // 10. Validate attendance freshness
        const freshness = await getAttendanceFreshness({

            pool: client,
            companyId

        });

        if (
            !freshness.is_fresh &&
            !advisor.is_manual_override
        ) {

            fail(
                409,
                "Attendance feed delayed. A valid manual presence confirmation is required"
            );

        }

        // 11. Assign advisor
        const updated = await client.query(`

            UPDATE ${DB_SCHEMA}.job_cards

            SET
                advisor_id = $1,
                status = 'INSPECTION',
                updated_at = NOW()

            WHERE company_id = $2
                AND branch_id = $3
                AND id = $4

            RETURNING *

        `, [
            advisorId,
            companyId,
            branchId,
            jobId
        ]);

        // 12. Record job event
        await client.query(`

            INSERT INTO ${DB_SCHEMA}.job_events (
                company_id,
                job_id,
                event_type,
                from_status,
                to_status,
                user_id,
                employee_id,
                metadata
            )

            VALUES (
                $1,
                $2,
                'advisor_assigned',
                'WAITING_ADVISOR',
                'INSPECTION',
                $3,
                $4,
                $5::jsonb
            )

        `, [
            companyId,
            jobId,
            userId,
            advisorId,
            JSON.stringify({
                advisor_name: advisor.name,
                attendance_source: advisor.source,
                is_manual_override: advisor.is_manual_override
            })
        ]);

        await client.query("COMMIT");

        // 13. Return success
        return res.status(200).json({

            success: true,

            message: "Service advisor assigned successfully",

            data: {
                ...updated.rows[0],
                advisor_name: advisor.name
            }

        });

    } catch (error) {

        if (client) {

            await client.query("ROLLBACK").catch(console.error);

        }

        if (!error.status) {
            console.error("[Advisor Assignment]", error);
        }

        return res.status(error.status || 500).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to assign service advisor"

        });

    } finally {

        client?.release();

    }
});

const JOB_TYPES = [
    "warranty",
    "accidental",
    "quick_repair",
    "service"
];

async function lockAuthorizedServiceJob(client, {
    companyId,
    branchId,
    jobId,
    userId,
    allowAdvisor = false,
    allowMechanic = false
}) {

    // Validate branch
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

    // Find and lock job card
    const found = await client.query(`

        SELECT *

        FROM ${DB_SCHEMA}.job_cards

        WHERE company_id = $1
            AND branch_id = $2
            AND id = $3

        FOR UPDATE

    `, [companyId, branchId, jobId]);

    if (!found.rowCount) {
        fail(404, "Job card not found");
    }

    const job = found.rows[0];

    // Check manager or admin access
    const manager = await client.query(`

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

    if (manager.rowCount) {
        return job;
    }

    // Check whether user is assigned advisor
    if (allowAdvisor && job.advisor_id !== null) {

        const advisor = await client.query(`

            SELECT e.id

            FROM ${DB_SCHEMA}.employees e

            JOIN ${DB_SCHEMA}.company_members cm
                ON cm.company_id = e.company_id
                AND cm.user_id = e.user_id

            WHERE e.company_id = $1
                AND e.branch_id = $2
                AND e.id = $3
                AND e.user_id = $4
                AND e.role = 'advisor'
                AND e.is_active = true
                AND e.mapping_status = 'mapped'
                AND cm.is_it_team = false

            FOR SHARE OF e, cm

        `, [
            companyId,
            branchId,
            job.advisor_id,
            userId
        ]);

        if (advisor.rowCount) {
            return job;
        }
    }

    if (allowMechanic && job.mechanic_id !== null) {
    const mechanic = await client.query(
        `
        SELECT e.id
        FROM ${DB_SCHEMA}.employees e
        JOIN ${DB_SCHEMA}.company_members cm
            ON cm.company_id = e.company_id
            AND cm.user_id = e.user_id
        WHERE e.company_id = $1
          AND e.branch_id = $2
          AND e.id = $3
          AND e.user_id = $4
          AND e.role = 'mechanic'
          AND e.is_active = true
          AND e.mapping_status = 'mapped'
          AND cm.is_it_team = false
        FOR SHARE OF e, cm
        `,
        [
            companyId,
            branchId,
            job.mechanic_id,
            userId
        ]
    );

    if (mechanic.rowCount > 0) {
        return job;
    }
}

    fail(
        403,
        "You are not authorized to perform this service action"
    );
}

// POST /api/jobs/:id/inspection
router.post("/:id/inspection", async (req, res) => {

    let client;

    try {

        const jobId = parseId(req.params.id);

        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);

        const jobType = req.body?.job_type;
        const notes = req.body?.inspection_notes;
        const rawEstimate = req.body?.estimate;

        // 1. Validate IDs
        if (!jobId || !companyId || !branchId) {

            fail(
                400,
                "Valid job id, company_id and branch_id are required"
            );

        }

        // 2. Validate service type
        if (!JOB_TYPES.includes(jobType)) {

            fail(400, "Invalid job type");

        }

        // 3. Validate inspection notes
        if (
            typeof notes !== "string" ||
            !notes.trim() ||
            notes.trim().length > 5000
        ) {

            fail(
                400,
                "Inspection notes are required and must not exceed 5000 characters"
            );

        }

        // 4. Validate estimate
        if (
            !["number", "string"].includes(typeof rawEstimate) ||
            !/^\d{1,12}(\.\d{1,2})?$/.test(String(rawEstimate))
        ) {

            fail(
                400,
                "Estimate must be a non-negative amount with up to 2 decimal places"
            );

        }

        const estimate = String(rawEstimate);

        // 5. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        // 6. Check company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // 7. Authorize user and lock job
        const job = await lockAuthorizedServiceJob(client, {

            companyId,
            branchId,
            jobId,
            userId,
            allowAdvisor: true

        });

        // 8. Validate current job status
        if (
            job.status !== "INSPECTION" ||
            job.advisor_id === null ||
            job.exit_at !== null
        ) {

            fail(
                409,
                "Job must be in INSPECTION status with an assigned advisor"
            );

        }

        // 9. Save inspection details
        const updated = await client.query(`

            UPDATE ${DB_SCHEMA}.job_cards

            SET
                job_type = $1,
                inspection_notes = $2,
                estimate = $3,
                updated_at = NOW()

            WHERE company_id = $4
                AND branch_id = $5
                AND id = $6

            RETURNING *

        `, [
            jobType,
            notes.trim(),
            estimate,
            companyId,
            branchId,
            jobId
        ]);

        // 10. Record inspection history
        await client.query(`

            INSERT INTO ${DB_SCHEMA}.job_events (
                company_id,
                job_id,
                event_type,
                from_status,
                to_status,
                user_id,
                employee_id,
                metadata
            )

            VALUES (
                $1,
                $2,
                'inspection_saved',
                'INSPECTION',
                'INSPECTION',
                $3,
                $4,
                $5::jsonb
            )

        `, [
            companyId,
            jobId,
            userId,
            job.advisor_id,

            JSON.stringify({

                job_type: jobType,
                inspection_notes: notes.trim(),
                estimate,

                previous_job_type: job.job_type,
                previous_inspection_notes: job.inspection_notes,
                previous_estimate: job.estimate

            })
        ]);

        await client.query("COMMIT");

        // 11. Return response
        return res.status(200).json({

            success: true,

            message: "Vehicle inspection and estimate saved successfully",

            data: updated.rows[0]

        });

    } catch (error) {

        if (client) {

            await client.query("ROLLBACK").catch(console.error);

        }

        if (!error.status) {

            console.error("[Service Inspection]", error);

        }

        return res.status(error.status || 500).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to save inspection"

        });

    } finally {

        client?.release();

    }
});

// Common quotation workflow handler
function createServiceQuoteHandler(action) {

    const approving = action === "approve";

    const fromStatus = approving
        ? "QUOTE_SENT"
        : "INSPECTION";

    const toStatus = approving
        ? "APPROVED"
        : "QUOTE_SENT";

    const eventType = approving
        ? "quote_approved"
        : "quote_sent";

    return async (req, res) => {

        let client;

        try {

            const jobId = parseId(req.params.id);
            const companyId = parseId(req.body?.company_id);
            const branchId = parseId(req.body?.branch_id);

            // 1. Validate request
            if (!jobId || !companyId || !branchId) {

                fail(
                    400,
                    "Valid job id, company_id and branch_id are required"
                );

            }

            const approvalNote =
                req.body?.approval_note ?? null;

            // 2. Validate manual customer approval
            if (approving) {

                if (req.body?.customer_approved !== true) {

                    fail(
                        400,
                        "Customer approval must be explicitly confirmed"
                    );

                }

                if (
                    approvalNote !== null &&
                    (
                        typeof approvalNote !== "string" ||
                        approvalNote.trim().length > 1000
                    )
                ) {

                    fail(
                        400,
                        "Approval note must be a string of up to 1000 characters"
                    );

                }
            }

            // 3. Authenticate user
            const userId = req.session
                ? await resolveUserId(req)
                : null;

            if (!userId) {
                fail(401, "Unauthenticated user");
            }

            // 4. Validate company access
            if (!(await assertCompanyAccess(
                req,
                res,
                companyId
            ))) {
                return;
            }

            client = await pool.connect();

            await client.query("BEGIN");

            // 5. Authorize user and lock job
            const job = await lockAuthorizedServiceJob(client, {

                companyId,
                branchId,
                jobId,
                userId,
                allowAdvisor: true

            });

            // 6. Validate current status
            if (
                job.status !== fromStatus ||
                job.advisor_id === null ||
                job.exit_at !== null
            ) {

                fail(
                    409,
                    approving
                        ? "Quotation must be sent before approval"
                        : "Job must be in INSPECTION status before sending quotation"
                );

            }

            // 7. Validate inspection and estimate
            if (
                !JOB_TYPES.includes(job.job_type) ||
                typeof job.inspection_notes !== "string" ||
                !job.inspection_notes.trim() ||
                job.estimate === null ||
                job.estimate === undefined ||
                !/^\d{1,12}(\.\d{1,2})?$/.test(
                    String(job.estimate)
                )
            ) {

                fail(
                    409,
                    "Complete inspection and estimate first"
                );

            }

            // 8. Update job status
            const updated = await client.query(`

                UPDATE ${DB_SCHEMA}.job_cards

                SET
                    status = $1,
                    updated_at = NOW()

                WHERE company_id = $2
                    AND branch_id = $3
                    AND id = $4

                RETURNING *

            `, [
                toStatus,
                companyId,
                branchId,
                jobId
            ]);

            // 9. Prepare event metadata
            const metadata = {

                source: "manual",
                job_type: job.job_type,
                estimate: String(job.estimate),

                ...(approving ? {

                    customer_approved: true,

                    approval_note:
                        approvalNote?.trim() || null

                } : {})

            };

            // 10. Store event history
            await client.query(`

                INSERT INTO ${DB_SCHEMA}.job_events (
                    company_id,
                    job_id,
                    event_type,
                    from_status,
                    to_status,
                    user_id,
                    employee_id,
                    metadata
                )

                VALUES (
                    $1, $2, $3, $4,
                    $5, $6, $7, $8::jsonb
                )

            `, [
                companyId,
                jobId,
                eventType,
                fromStatus,
                toStatus,
                userId,
                job.advisor_id,
                JSON.stringify(metadata)
            ]);

            await client.query("COMMIT");

            // 11. Return response
            return res.status(200).json({

                success: true,

                message: approving
                    ? "Customer quotation approval recorded successfully"
                    : "Quotation marked as sent successfully",

                data: updated.rows[0]

            });

        } catch (error) {

            if (client) {

                await client.query("ROLLBACK")
                    .catch(console.error);

            }

            if (!error.status) {

                console.error("[Service Quotation]", error);

            }

            return res.status(error.status || 500).json({

                success: false,

                message: error.status
                    ? error.message
                    : "Failed to update service quotation"

            });

        } finally {

            client?.release();

        }
    };
}

// POST /api/jobs/:id/quote/send
router.post(
    "/:id/quote/send",
    createServiceQuoteHandler("send")
);

// POST /api/jobs/:id/quote/approve
router.post(
    "/:id/quote/approve",
    createServiceQuoteHandler("approve")
);

// POST /api/jobs/:id/mechanic
router.post("/:id/mechanic", async (req, res) => {

    let client;

    try {

        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);
        const mechanicId = parseId(req.body?.mechanic_id);

        // 1. Validate request
        if (
            !jobId ||
            !companyId ||
            !branchId ||
            !mechanicId
        ) {

            fail(
                400,
                "Valid job id, company_id, branch_id and mechanic_id are required"
            );

        }

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // 4. Coordinate with attendance synchronization
        const attendanceLock = await client.query(`

            SELECT pg_try_advisory_xact_lock(
                8241,
                $1::integer
            ) AS locked

        `, [companyId]);

        if (!attendanceLock.rows[0].locked) {

            fail(
                409,
                "Attendance synchronization or update is in progress. Please retry."
            );

        }

        // 5. Authorize manager/admin and lock job
        const job = await lockAuthorizedServiceJob(client, {

            companyId,
            branchId,
            jobId,
            userId

        });

        // 6. Validate quotation approval
        if (
            job.status !== "APPROVED" ||
            job.advisor_id === null ||
            job.mechanic_id !== null ||
            job.bay !== null ||
            job.exit_at !== null
        ) {

            fail(
                409,
                "Quotation must be approved and job must be waiting for mechanic and bay allocation"
            );

        }

        // 7. Validate mechanic and attendance
        const mechanicResult = await client.query(`

            SELECT
                e.id,
                e.name,
                a.source,
                a.is_manual_override

            FROM ${DB_SCHEMA}.employees e

            JOIN ${DB_SCHEMA}.employee_attendance a
                ON a.company_id = e.company_id
                AND a.employee_id = e.id

            JOIN ${DB_SCHEMA}.company_members cm
                ON cm.company_id = e.company_id
                AND cm.user_id = e.user_id

            WHERE e.company_id = $1
                AND e.branch_id = $2
                AND e.id = $3

                AND e.role = 'mechanic'
                AND e.is_active = true
                AND e.mapping_status = 'mapped'
                AND cm.is_it_team = false

                AND a.attendance_date =
                    (NOW() AT TIME ZONE 'Asia/Kolkata')::date

                AND a.attendance_status = 'present'
                AND a.is_present = true

            FOR SHARE OF e, a, cm

        `, [companyId, branchId, mechanicId]);

        if (!mechanicResult.rowCount) {

            fail(
                409,
                "Mechanic must be active, mapped and present in this branch"
            );

        }

        const mechanic = mechanicResult.rows[0];

        // 8. Check attendance freshness
        const freshness = await getAttendanceFreshness({

            pool: client,
            companyId

        });

        if (
            !freshness.is_fresh &&
            !mechanic.is_manual_override
        ) {

            fail(
                409,
                "Attendance feed delayed. A valid manual presence confirmation is required"
            );

        }

                // 9. Determine required bay type from job type

        let requiredBayType;

        switch (job.job_type) {

            case "quick_repair":
                requiredBayType = "quick_repair";
                break;

            case "service":
                requiredBayType = "service";
                break;

            case "warranty":
            case "accidental":
                requiredBayType = "insurance_warranty";
                break;

            default:
                fail(
                    409,
                    "Job must have a valid work type before bay allocation"
                );
        }

        // Automatically find first available matching bay
        const bayResult = await client.query(`

            SELECT
                sb.bay_code,
                sb.bay_type

            FROM ${DB_SCHEMA}.service_bays sb

            WHERE sb.company_id = $1
                AND sb.branch_id = $2
                AND sb.is_active = true
                AND sb.bay_type = $3

                AND NOT EXISTS (

                    SELECT 1

                    FROM ${DB_SCHEMA}.job_cards jc

                    WHERE jc.company_id = sb.company_id
                        AND jc.branch_id = sb.branch_id
                        AND jc.bay = sb.bay_code
                        AND jc.status = 'ON_BAY'

                )

            ORDER BY sb.bay_code, sb.id

            LIMIT 1

            FOR UPDATE OF sb SKIP LOCKED

        `, [
            companyId,
            branchId,
            requiredBayType
        ]);

        if (!bayResult.rowCount) {

            fail(
                409,
                `No free service bay available for bay type: ${requiredBayType}`
            );

        }

        const bay = bayResult.rows[0].bay_code;

        // 10. Assign mechanic and bay
        const updated = await client.query(`

            UPDATE ${DB_SCHEMA}.job_cards

            SET
                mechanic_id = $1,
                bay = $2,
                status = 'ON_BAY',
                updated_at = NOW()

            WHERE company_id = $3
                AND branch_id = $4
                AND id = $5

            RETURNING *

        `, [
            mechanicId,
            bay,
            companyId,
            branchId,
            jobId
        ]);

        // 11. Record allocation history
        await client.query(`

            INSERT INTO ${DB_SCHEMA}.job_events (
                company_id,
                job_id,
                event_type,
                from_status,
                to_status,
                user_id,
                employee_id,
                metadata
            )

            VALUES (
                $1,
                $2,
                'mechanic_assigned',
                'APPROVED',
                'ON_BAY',
                $3,
                $4,
                $5::jsonb
            )

        `, [
            companyId,
            jobId,
            userId,
            mechanicId,

            JSON.stringify({

    mechanic_name: mechanic.name,
    bay,
    job_type: job.job_type,
    bay_type: requiredBayType,

    attendance_source: mechanic.source,

                is_manual_override:
                    mechanic.is_manual_override

            })
        ]);

        await client.query("COMMIT");

        // 12. Return response
        return res.status(200).json({

            success: true,

            message:
                "Mechanic assigned and service bay allocated successfully",

            data: {
                ...updated.rows[0],
                mechanic_name: mechanic.name
            }

        });

    } catch (error) {

        if (client) {

            await client.query("ROLLBACK")
                .catch(console.error);

        }

        // Handle concurrent bay allocation conflict
        if (
            error.code === "23505" &&
            error.constraint === "job_cards_active_bay_uq"
        ) {

            return res.status(409).json({

                success: false,

                message:
                    "Service bay is already allocated. Please retry."

            });

        }

        if (!error.status) {

            console.error("[Mechanic Allocation]", error);

        }

        return res.status(error.status || 500).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to assign mechanic and service bay"

        });

    } finally {

        client?.release();

    }
});


// GET /api/jobs/bays
router.get("/bays", async (req, res) => {

    let client;

    try {

        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        // 1. Validate request
        if (!companyId || !branchId) {

            fail(
                400,
                "Valid company_id and branch_id are required"
            );

        }

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated user");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"
        );

        // 4. Validate manager or admin access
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

        // 5. Validate active branch
        const branch = await client.query(`

            SELECT id, name

            FROM ${DB_SCHEMA}.branches

            WHERE company_id = $1
                AND id = $2
                AND is_active = true

        `, [companyId, branchId]);

        if (!branch.rowCount) {

            fail(404, "Active company branch not found");

        }

        // 6. Get service bay availability
        const result = await client.query(`

            SELECT

                sb.id AS bay_id,

                sb.bay_code,

                sb.bay_type,

                CASE
                    WHEN jc.id IS NOT NULL THEN 'BUSY'
                    ELSE 'FREE'
                END AS bay_status,

                jc.id AS job_id,

                jc.plate,

                jc.mechanic_id,

                e.name AS mechanic_name

            FROM ${DB_SCHEMA}.service_bays sb

            LEFT JOIN ${DB_SCHEMA}.job_cards jc
                ON jc.company_id = sb.company_id
                AND jc.branch_id = sb.branch_id
                AND jc.bay = sb.bay_code
                AND jc.status = 'ON_BAY'

            LEFT JOIN ${DB_SCHEMA}.employees e
                ON e.company_id = jc.company_id
                AND e.id = jc.mechanic_id

            WHERE sb.company_id = $1
                AND sb.branch_id = $2
                AND sb.is_active = true

            ORDER BY sb.bay_code, sb.id

        `, [companyId, branchId]);

        const bays = result.rows;

        // 7. Calculate summary
        const totalBays = bays.length;

        const busyBays = bays.filter(
            bay => bay.bay_status === "BUSY"
        ).length;

        const freeBays = totalBays - busyBays;

        await client.query("COMMIT");

        // 8. Return response
        return res.status(200).json({

            success: true,

            message: "Service bay availability fetched successfully",

            company_id: companyId,
            branch_id: branchId,
            branch_name: branch.rows[0].name,

            total_bays: totalBays,
            busy_bays: busyBays,
            free_bays: freeBays,

            data: bays

        });

    } catch (error) {

        if (client) {

            await client.query("ROLLBACK")
                .catch(console.error);

        }

        if (!error.status) {

            console.error("[Service Bays]", error);

        }

        return res.status(error.status || 500).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to fetch service bays"

        });

    } finally {

        client?.release();

    }
});

// POST /api/jobs/:id/work-done
router.post("/:id/work-done", async (req, res) => {
    let client;

    try {
        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);

        const completionNotes =
            req.body?.completion_notes ?? null;

        if (!jobId || !companyId || !branchId) {
            return res.status(400).json({
                success: false,
                message: "Valid job_id, company_id and branch_id are required"
            });
        }

        if (
            completionNotes !== null &&
            (
                typeof completionNotes !== "string" ||
                completionNotes.length > 5000
            )
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid completion notes"
            });
        }

        const userId = await resolveUserId(req);

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated"
            });
        }

        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        const job = await lockAuthorizedServiceJob(client, {
            companyId,
            branchId,
            jobId,
            userId,
            allowMechanic: true
        });

        // Validate current job status
        if (job.status !== "ON_BAY") {
            fail(409, "Only an ON_BAY job can be marked as work done");
        }

        if (!job.mechanic_id || !job.bay || job.exit_at) {
            fail(409, "Invalid mechanic or bay assignment, or vehicle already exited");
        }

        // Complete service and release bay
        const updated = await client.query(
            `
            UPDATE ${DB_SCHEMA}.job_cards
            SET status = 'WAITING_PAYMENT',
                updated_at = NOW()
            WHERE id = $1
              AND company_id = $2
              AND branch_id = $3
            RETURNING *
            `,
            [jobId, companyId, branchId]
        );

        // Record service completion event
        await client.query(
            `
            INSERT INTO ${DB_SCHEMA}.job_events (
                company_id,
                job_id,
                event_type,
                from_status,
                to_status,
                user_id,
                employee_id,
                metadata
            )
            VALUES (
                $1,
                $2,
                'service_completed',
                'ON_BAY',
                'WAITING_PAYMENT',
                $3,
                $4,
                $5::jsonb
            )
            `,
            [
                companyId,
                jobId,
                userId,
                job.mechanic_id,
                JSON.stringify({
                    bay: job.bay,
                    estimate: job.estimate,
                    completion_notes: completionNotes
                })
            ]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Service work completed and service bay released successfully",
            data: updated.rows[0]
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.statusCode || error.status || 500;

        if (status >= 500) {
            console.error("Work done error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to complete service work"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// Convert a valid monetary amount to integer paise
function servicePaymentCents(value) {
    if (
        typeof value !== "string" &&
        typeof value !== "number"
    ) {
        return null;
    }

    const amount = String(value).trim();

    if (!/^\d{1,12}(\.\d{1,2})?$/.test(amount)) {
        return null;
    }

    const [rupees, paise = ""] = amount.split(".");

    return (
        Number(rupees) * 100 +
        Number(paise.padEnd(2, "0"))
    );
}

// POST /api/jobs/:id/payment-received
router.post("/:id/payment-received", async (req, res) => {
    let client;

    try {
        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);

        const {
            payment_amount,
            payment_mode,
            payment_reference = null
        } = req.body || {};

        if (!jobId || !companyId || !branchId) {
            fail(
                400,
                "Valid job_id, company_id and branch_id are required"
            );
        }

        const paymentCents = servicePaymentCents(payment_amount);

        if (paymentCents === null) {
            fail(400, "Valid payment amount is required");
        }

        const allowedModes = [
            "cash",
            "upi",
            "card",
            "bank_transfer",
            "no_charge"
        ];

        if (!allowedModes.includes(payment_mode)) {
            fail(400, "Invalid payment mode");
        }

        if (
            (paymentCents === 0 && payment_mode !== "no_charge") ||
            (paymentCents > 0 && payment_mode === "no_charge")
        ) {
            fail(400, "Payment amount does not match payment mode");
        }

        if (
            payment_reference !== null &&
            (
                typeof payment_reference !== "string" ||
                payment_reference.length > 200
            )
        ) {
            fail(400, "Invalid payment reference");
        }

        // Validate authenticated session
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // Validate company access
        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // Validate active branch
        const branch = await client.query(
            `
            SELECT id
            FROM ${DB_SCHEMA}.branches
            WHERE id = $1
              AND company_id = $2
              AND is_active = true
            FOR SHARE
            `,
            [branchId, companyId]
        );

        if (!branch.rowCount) {
            fail(404, "Active branch not found");
        }

        // Only cashier or accountant can confirm payment
        const access = await client.query(
            `
            SELECT r.key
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
              AND r.key IN ('admin','accountant', 'cashier')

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
                "Admin, cashier or accountant access required for payment confirmation"
            );
        }

        // Fetch and lock job card
        const result = await client.query(
            `
            SELECT *
            FROM ${DB_SCHEMA}.job_cards
            WHERE id = $1
              AND company_id = $2
              AND branch_id = $3
            FOR UPDATE
            `,
            [jobId, companyId, branchId]
        );

        if (!result.rowCount) {
            fail(404, "Job card not found");
        }

        const job = result.rows[0];

        // Validate job status
        if (job.status !== "WAITING_PAYMENT") {
            fail(409, "Job card is not waiting for payment");
        }

        if (job.exit_at) {
            fail(409, "Vehicle has already exited");
        }

        // Validate approved estimate
        const estimateCents = servicePaymentCents(job.estimate);

        if (estimateCents === null) {
            fail(409, "Valid approved estimate is required");
        }

        if (paymentCents !== estimateCents) {
            fail(
                400,
                "Payment amount must match the approved service estimate"
            );
        }

        const confirmedAmount =
            `${Math.floor(paymentCents / 100)}.` +
            String(paymentCents % 100).padStart(2, "0");

        // Enable vehicle for delivery
        const updated = await client.query(
            `
            UPDATE ${DB_SCHEMA}.job_cards
            SET status = 'READY_FOR_DELIVERY',
                updated_at = NOW()
            WHERE id = $1
              AND company_id = $2
              AND branch_id = $3
            RETURNING *
            `,
            [jobId, companyId, branchId]
        );

        const paymentDetails = {
            payment_amount: confirmedAmount,
            payment_mode,
            payment_reference:
                payment_reference?.trim() || null,
            confirmed_by: userId,
            confirmed_by_role: access.rows[0].key
        };

        // Record payment confirmation event
        await client.query(
            `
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
                'payment_received',
                'WAITING_PAYMENT',
                'READY_FOR_DELIVERY',
                $3,
                $4::jsonb
            )
            `,
            [
                companyId,
                jobId,
                userId,
                JSON.stringify(paymentDetails)
            ]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Payment confirmed and vehicle enabled for delivery",
            data: {
                ...updated.rows[0],
                payment: paymentDetails
            }
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.statusCode || error.status || 500;

        if (status >= 500) {
            console.error("Service payment error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to confirm service payment"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// POST /api/jobs/:id/handover
router.post("/:id/handover", async (req, res) => {
    let client;

    try {
        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);

        const handoverNotes = req.body?.handover_notes ?? null;

        // Validate required IDs
        if (!jobId || !companyId || !branchId) {
            fail(
                400,
                "Valid job_id, company_id and branch_id are required"
            );
        }

        if (
            handoverNotes !== null &&
            (
                typeof handoverNotes !== "string" ||
                handoverNotes.length > 5000
            )
        ) {
            fail(400, "Invalid handover notes");
        }

        // Validate authenticated user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // Validate company access
        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // Validate manager, admin or assigned advisor
        const job = await lockAuthorizedServiceJob(client, {
            companyId,
            branchId,
            jobId,
            userId,
            allowAdvisor: true
        });

        // Vehicle must be ready for delivery
        if (job.status !== "READY_FOR_DELIVERY") {
            fail(
                409,
                "Only a vehicle ready for delivery can be handed over"
            );
        }

        if (job.exit_at) {
            fail(409, "Vehicle has already exited");
        }

        // Verify payment confirmation event
        const payment = await client.query(
            `
            SELECT id, user_id, metadata, at
            FROM ${DB_SCHEMA}.job_events
            WHERE company_id = $1
              AND job_id = $2
              AND event_type = 'payment_received'
              AND from_status = 'WAITING_PAYMENT'
              AND to_status = 'READY_FOR_DELIVERY'
            ORDER BY id DESC
            LIMIT 1
            `,
            [companyId, jobId]
        );

        if (!payment.rowCount) {
            fail(
                409,
                "Payment confirmation is required before vehicle handover"
            );
        }

        // Complete job card
        const updated = await client.query(
            `
            UPDATE ${DB_SCHEMA}.job_cards
            SET status = 'COMPLETED',
                updated_at = NOW()
            WHERE id = $1
              AND company_id = $2
              AND branch_id = $3
            RETURNING *
            `,
            [jobId, companyId, branchId]
        );

        // Record handover event
        await client.query(
            `
            INSERT INTO ${DB_SCHEMA}.job_events (
                company_id,
                job_id,
                event_type,
                from_status,
                to_status,
                user_id,
                employee_id,
                metadata
            )
            VALUES (
                $1,
                $2,
                'vehicle_handover',
                'READY_FOR_DELIVERY',
                'COMPLETED',
                $3,
                $4,
                $5::jsonb
            )
            `,
            [
                companyId,
                jobId,
                userId,
                job.advisor_id,
                JSON.stringify({
                    plate: job.plate,
                    payment_event_id: payment.rows[0].id,
                    payment_confirmed_by: payment.rows[0].user_id,
                    handover_notes: handoverNotes
                })
            ]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Vehicle handed over successfully",
            data: updated.rows[0]
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.statusCode || error.status || 500;

        if (status >= 500) {
            console.error("Vehicle handover error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to complete vehicle handover"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// POST /api/jobs/:id/gate-pass
router.post("/:id/gate-pass", async (req, res) => {

    let client;

    try {

        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);

        // 1. Validate IDs
        if (!jobId || !companyId || !branchId) {

            fail(
                400,
                "Valid job_id, company_id and branch_id are required"
            );
        }

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // 4. Validate admin, manager or assigned advisor
        const job = await lockAuthorizedServiceJob(client, {

            companyId,
            branchId,
            jobId,
            userId,
            allowAdvisor: true

        });

        // 5. Check whether gate pass already exists
        const existing = await client.query(
            `
            SELECT *
            FROM ${DB_SCHEMA}.service_gate_passes

            WHERE company_id = $1
                AND branch_id = $2
                AND job_id = $3
            `,
            [companyId, branchId, jobId]
        );

        if (existing.rowCount) {

            await client.query("COMMIT");

            return res.status(200).json({
                success: true,
                message: "Service gate pass already issued",
                data: existing.rows[0]
            });
        }

        // 6. Validate vehicle handover status
        if (job.status !== "COMPLETED") {

            fail(
                409,
                "Vehicle handover must be completed before issuing gate pass"
            );
        }

        if (job.exit_at) {

            fail(
                409,
                "Vehicle has already exited"
            );
        }

        // 7. Verify actual vehicle handover
        const handoverResult = await client.query(
            `
            SELECT id, metadata, at

            FROM ${DB_SCHEMA}.job_events

            WHERE company_id = $1
                AND job_id = $2
                AND event_type = 'vehicle_handover'
                AND from_status = 'READY_FOR_DELIVERY'
                AND to_status = 'COMPLETED'

            ORDER BY id DESC
            LIMIT 1
            `,
            [companyId, jobId]
        );

        if (!handoverResult.rowCount) {

            fail(
                409,
                "Vehicle handover confirmation is required"
            );
        }

        const handover = handoverResult.rows[0];

        // 8. Verify the payment linked to handover
        const paymentEventId = parseId(
            handover.metadata?.payment_event_id
        );

        if (!paymentEventId) {

            fail(
                409,
                "Valid payment confirmation is required"
            );
        }

        const paymentResult = await client.query(
            `
            SELECT id, metadata, at

            FROM ${DB_SCHEMA}.job_events

            WHERE id = $1
                AND company_id = $2
                AND job_id = $3
                AND event_type = 'payment_received'
                AND from_status = 'WAITING_PAYMENT'
                AND to_status = 'READY_FOR_DELIVERY'
            `,
            [
                paymentEventId,
                companyId,
                jobId
            ]
        );

        if (!paymentResult.rowCount) {

            fail(
                409,
                "Payment confirmation is required before issuing gate pass"
            );
        }

        const payment = paymentResult.rows[0];

        const paidAmount = servicePaymentCents(
            payment.metadata?.payment_amount
        );

        const estimate = servicePaymentCents(job.estimate);

        if (
            paidAmount === null ||
            estimate === null ||
            paidAmount !== estimate
        ) {

            fail(
                409,
                "Valid completed payment is required before issuing gate pass"
            );
        }

        // 9. Fetch company, branch and advisor details
        const detailsResult = await client.query(
            `
            SELECT
                c.name AS company_name,
                b.name AS branch_name,
                b.code AS branch_code,
                e.name AS advisor_name

            FROM ${DB_SCHEMA}.companies c

            JOIN ${DB_SCHEMA}.branches b
                ON b.company_id = c.id

            LEFT JOIN ${DB_SCHEMA}.employees e
                ON e.company_id = c.id
                AND e.branch_id = b.id
                AND e.id = $3

            WHERE c.id = $1
                AND b.id = $2
            `,
            [
                companyId,
                branchId,
                job.advisor_id
            ]
        );

        const details = detailsResult.rows[0];

        // 10. Generate branch-wise gate pass number
        const sequence = await client.query(
            `
            INSERT INTO
                ${DB_SCHEMA}.service_gate_pass_sequences AS s (
                    company_id,
                    branch_id,
                    last_number
                )

            VALUES ($1, $2, 1)

            ON CONFLICT (company_id, branch_id)

            DO UPDATE SET
                last_number = s.last_number + 1

            RETURNING last_number
            `,
            [companyId, branchId]
        );

        const gatePassNo =
            "SGP-" +
            String(sequence.rows[0].last_number)
                .padStart(5, "0");

        // 11. Prepare original print details
        const snapshot = {

            company_name: details.company_name,
            branch_name: details.branch_name,
            branch_code: details.branch_code,

            job_card_no: job.job_card_no,
            plate: job.plate,
            job_type: job.job_type,

            customer_name: job.customer_name,
            vehicle_model_name: job.vehicle_model_name,

            advisor_name: details.advisor_name,

            estimate: job.estimate,

            payment_amount:
                payment.metadata.payment_amount,

            payment_mode:
                payment.metadata.payment_mode,

            payment_status: "PAID",

            payment_at: payment.at,
            handover_at: handover.at

        };

        // 12. Create service gate pass
        const inserted = await client.query(
            `
            INSERT INTO ${DB_SCHEMA}.service_gate_passes (

                company_id,
                branch_id,
                job_id,
                gate_pass_no,
                payment_event_id,
                handover_event_id,
                snapshot,
                issued_by

            )

            VALUES (
                $1, $2, $3, $4,
                $5, $6, $7::jsonb, $8
            )

            RETURNING *
            `,
            [
                companyId,
                branchId,
                jobId,
                gatePassNo,
                payment.id,
                handover.id,
                JSON.stringify(snapshot),
                userId
            ]
        );

        const gatePass = inserted.rows[0];

        // 13. Record gate pass issue history
        await client.query(
            `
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
                'service_gate_pass_issued',
                'COMPLETED',
                'COMPLETED',
                $3,
                $4::jsonb
            )
            `,
            [
                companyId,
                jobId,
                userId,
                JSON.stringify({
                    gate_pass_id: gatePass.id,
                    gate_pass_no: gatePassNo
                })
            ]
        );

        await client.query("COMMIT");

        return res.status(201).json({

            success: true,

            message:
                "Service gate pass issued successfully",

            data: gatePass

        });

    } catch (error) {

        if (client) {

            await client.query("ROLLBACK")
                .catch(console.error);
        }

        if (!error.status) {

            console.error(
                "[Service Gate Pass]",
                error
            );
        }

        return res.status(error.status || 500).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to issue service gate pass"

        });

    } finally {

        client?.release();
    }

});

// Escape all dynamic values before rendering HTML
function escapeGatePassHtml(value) {

    return String(value ?? "—").replace(
        /[&<>"']/g,
        char => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        })[char]
    );
}

// Render the original issued gate pass
function renderServiceGatePass(pass) {

    const s = pass.snapshot;
    const e = escapeGatePassHtml;

    const issuedAt = new Intl.DateTimeFormat("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Kolkata"
    }).format(new Date(pass.issued_at));

    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>${e(pass.gate_pass_no)} - Service Gate Pass</title>

    <style>
        @page {
            size: A5 portrait;
            margin: 10mm;
        }

        body {
            font-family: Arial, sans-serif;
            color: #111;
            font-size: 13px;
        }

        .gate-pass {
            max-width: 540px;
            margin: auto;
            border: 1px solid #333;
            padding: 20px;
        }

        h2, h3, .center {
            text-align: center;
            margin: 6px 0;
        }

        table {
            width: 100%;
            border-collapse: collapse;
            margin-top: 16px;
        }

        td {
            padding: 8px;
            border-bottom: 1px solid #ddd;
            overflow-wrap: anywhere;
        }

        td:first-child {
            width: 42%;
            font-weight: bold;
        }

        .paid {
            font-weight: bold;
        }

        .signatures {
            display: flex;
            justify-content: space-between;
            margin-top: 55px;
            gap: 16px;
        }

        @media print {
            .gate-pass {
                margin: 0;
            }
        }
    </style>
</head>

<body>

    <div class="gate-pass">

        <h2>${e(s.company_name)}</h2>

        <p class="center">${e(s.branch_name)}</p>

        <h3>SERVICE GATE PASS</h3>

        <table>

            <tr>
                <td>Gate Pass No.</td>
                <td>${e(pass.gate_pass_no)}</td>
            </tr>

            <tr>
                <td>Issued Date & Time</td>
                <td>${e(issuedAt)}</td>
            </tr>

            <tr>
                <td>Job Card No.</td>
                <td>${e(s.job_card_no)}</td>
            </tr>

            <tr>
                <td>Vehicle Number</td>
                <td>${e(s.plate)}</td>
            </tr>

            <tr>
                <td>Customer Name</td>
                <td>${e(s.customer_name)}</td>
            </tr>

            <tr>
                <td>Vehicle Model</td>
                <td>${e(s.vehicle_model_name)}</td>
            </tr>

            <tr>
                <td>Service Type</td>
                <td>${e(s.job_type)}</td>
            </tr>

            <tr>
                <td>Service Advisor</td>
                <td>${e(s.advisor_name)}</td>
            </tr>

            <tr>
                <td>Payment Amount</td>
                <td>₹ ${e(s.payment_amount)}</td>
            </tr>

            <tr>
                <td>Payment Mode</td>
                <td>${e(s.payment_mode)}</td>
            </tr>

            <tr>
                <td>Payment Status</td>
                <td class="paid">${e(s.payment_status)}</td>
            </tr>

        </table>

        <div class="signatures">
            <span>Advisor Signature</span>
            <span>Security Signature</span>
        </div>

    </div>

</body>
</html>
    `;
}

// GET /api/jobs/:id/gate-pass/print
router.get("/:id/gate-pass/print", async (req, res) => {

    let client;

    try {

        const jobId = parseId(req.params.id);
        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        // 1. Validate IDs
        if (!jobId || !companyId || !branchId) {

            fail(
                400,
                "Valid job_id, company_id and branch_id are required"
            );
        }

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // 4. Authorize admin, manager or assigned advisor
        await lockAuthorizedServiceJob(client, {

            companyId,
            branchId,
            jobId,
            userId,
            allowAdvisor: true

        });

        // 5. Fetch the original gate pass
        const result = await client.query(
            `
            SELECT *

            FROM ${DB_SCHEMA}.service_gate_passes

            WHERE company_id = $1
                AND branch_id = $2
                AND job_id = $3
            `,
            [companyId, branchId, jobId]
        );

        if (!result.rowCount) {

            fail(
                404,
                "Service gate pass not found"
            );
        }

        const html = renderServiceGatePass(result.rows[0]);

        await client.query("COMMIT");

        // 6. Return printable HTML
        return res
            .status(200)
            .set("Cache-Control", "no-store")
            .set(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
            )
            .type("html")
            .send(html);

    } catch (error) {

        if (client) {

            await client.query("ROLLBACK")
                .catch(console.error);
        }

        if (!error.status) {

            console.error(
                "[Print Service Gate Pass]",
                error
            );
        }

        return res.status(error.status || 500).json({

            success: false,

            message: error.status
                ? error.message
                : "Failed to print service gate pass"

        });

    } finally {

        client?.release();

    }

});

// POST /api/jobs/:id/exit
router.post("/:id/exit", async (req, res) => {
    let client;

    try {
        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);

        // Validate IDs
        if (!jobId || !companyId || !branchId) {
            fail(
                400,
                "Valid job_id, company_id and branch_id are required"
            );
        }

        // Validate authenticated user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // Validate company access
        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // Manager or admin authorization
        const job = await lockAuthorizedServiceJob(client, {
            companyId,
            branchId,
            jobId,
            userId
        });

        // Reject duplicate vehicle exit
        if (job.exit_at) {
            fail(409, "Vehicle exit has already been recorded");
        }

        // Vehicle handover must be completed
        if (job.status !== "COMPLETED") {
            fail(
                409,
                "Vehicle cannot exit before handover is completed"
            );
        }

        // Verify actual handover event
        const handover = await client.query(
            `
            SELECT id
            FROM ${DB_SCHEMA}.job_events
            WHERE company_id = $1
              AND job_id = $2
              AND event_type = 'vehicle_handover'
              AND from_status = 'READY_FOR_DELIVERY'
              AND to_status = 'COMPLETED'
            ORDER BY id DESC
            LIMIT 1
            `,
            [companyId, jobId]
        );

        if (!handover.rowCount) {
            fail(409, "Vehicle handover confirmation is required");
        }

                // Verify service gate pass was issued
        const gatePass = await client.query(
            `
            SELECT id, gate_pass_no

            FROM ${DB_SCHEMA}.service_gate_passes

            WHERE company_id = $1
                AND branch_id = $2
                AND job_id = $3
                AND handover_event_id = $4

            LIMIT 1
            `,
            [
                companyId,
                branchId,
                jobId,
                handover.rows[0].id
            ]
        );

        if (!gatePass.rowCount) {

            fail(
                409,
                "Service gate pass must be issued before vehicle exit"
            );
        }

        // Record physical vehicle exit
        const updated = await client.query(
            `
            UPDATE ${DB_SCHEMA}.job_cards
            SET exit_at = NOW(),
                updated_at = NOW()
            WHERE id = $1
              AND company_id = $2
              AND branch_id = $3
            RETURNING *
            `,
            [jobId, companyId, branchId]
        );

        // Record gate exit event
        await client.query(
            `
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
                'vehicle_exit',
                'COMPLETED',
                'COMPLETED',
                $3,
                $4::jsonb
            )
            `,
            [
                companyId,
                jobId,
                userId,
                JSON.stringify({
                    plate: job.plate,
                    source: "manual",
                    handover_event_id: handover.rows[0].id,
                    gate_pass_id: gatePass.rows[0].id,
                    gate_pass_no: gatePass.rows[0].gate_pass_no
                })
            ]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Vehicle exit recorded successfully",
            data: updated.rows[0]
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.statusCode || error.status || 500;

        if (status >= 500) {
            console.error("Vehicle exit error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to record vehicle exit"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// GET /api/jobs/dashboard
router.get("/dashboard", async (req, res) => {
    let client;

    try {
        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        if (!companyId || !branchId) {
            fail(400, "Valid company_id and branch_id are required");
        }

        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"
        );

        // 1. Validate branch
        const branch = await client.query(
            `
            SELECT id, name
            FROM ${DB_SCHEMA}.branches
            WHERE id = $1
              AND company_id = $2
              AND is_active = true
            `,
            [branchId, companyId]
        );

        if (!branch.rowCount) {
            fail(404, "Active branch not found");
        }

        // 2. Validate manager or admin access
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
            `,
            [companyId, userId, branchId]
        );

        if (!access.rowCount) {
            fail(403, "Manager or admin access required");
        }

        const params = [companyId, branchId];

        // 3. Current workflow stage counts
        const stageResult = await client.query(
            `
            SELECT
                status,
                COUNT(*)::int AS total
            FROM ${DB_SCHEMA}.job_cards
            WHERE company_id = $1
              AND branch_id = $2
              AND status <> 'COMPLETED'
              AND exit_at IS NULL
            GROUP BY status
            `,
            params
        );

        const stages = {
            WAITING_ADVISOR: 0,
            INSPECTION: 0,
            QUOTE_SENT: 0,
            APPROVED: 0,
            ON_BAY: 0,
            WAITING_PAYMENT: 0,
            READY_FOR_DELIVERY: 0,
            COMPLETED: 0
        };

        for (const row of stageResult.rows) {
            if (Object.hasOwn(stages, row.status)) {
                stages[row.status] = row.total;
            }
        }

        // 4. Delivered today using Indian timezone
        const deliveredResult = await client.query(
            `
            WITH day_bounds AS (
                SELECT (
                    NOW() AT TIME ZONE 'Asia/Kolkata'
                )::date AS today
            )
            SELECT
                d.today::text AS dashboard_date,
                COUNT(DISTINCT je.job_id)::int AS delivered_today
            FROM day_bounds d

            LEFT JOIN ${DB_SCHEMA}.job_events je
                ON je.company_id = $1
                AND je.event_type = 'vehicle_handover'
                AND je.at >= (
                    d.today::timestamp
                    AT TIME ZONE 'Asia/Kolkata'
                )
                AND je.at < (
                    (d.today + 1)::timestamp
                    AT TIME ZONE 'Asia/Kolkata'
                )
                AND EXISTS (
                    SELECT 1
                    FROM ${DB_SCHEMA}.job_cards jc
                    WHERE jc.id = je.job_id
                      AND jc.company_id = je.company_id
                      AND jc.branch_id = $2
                )

            GROUP BY d.today
            `,
            params
        );

        const daily = deliveredResult.rows[0];

        stages.COMPLETED = daily.delivered_today;

        // 5. Service bay availability
        const bayResult = await client.query(
            `
            SELECT
                sb.id AS bay_id,
                sb.bay_code,
                CASE
                    WHEN jc.id IS NULL THEN 'FREE'
                    ELSE 'BUSY'
                END AS bay_status,
                jc.id AS job_id,
                jc.plate,
                jc.mechanic_id,
                e.name AS mechanic_name

            FROM ${DB_SCHEMA}.service_bays sb

            LEFT JOIN ${DB_SCHEMA}.job_cards jc
                ON jc.company_id = sb.company_id
                AND jc.branch_id = sb.branch_id
                AND jc.bay = sb.bay_code
                AND jc.status = 'ON_BAY'
                AND jc.exit_at IS NULL

            LEFT JOIN ${DB_SCHEMA}.employees e
                ON e.id = jc.mechanic_id
                AND e.company_id = jc.company_id

            WHERE sb.company_id = $1
              AND sb.branch_id = $2
              AND sb.is_active = true

            ORDER BY sb.bay_code
            `,
            params
        );

        const busyBays = bayResult.rows.filter(
            bay => bay.bay_status === "BUSY"
        ).length;

        // 6. Advisor and mechanic workload
        const workloadResult = await client.query(
            `
            SELECT
                e.id AS employee_id,
                e.name,
                e.role,
                COUNT(jc.id)::int AS open_job_count

            FROM ${DB_SCHEMA}.employees e

            LEFT JOIN ${DB_SCHEMA}.job_cards jc
                ON jc.company_id = e.company_id
                AND jc.branch_id = e.branch_id
                AND jc.exit_at IS NULL
                AND (
                    (
                        e.role = 'advisor'
                        AND jc.advisor_id = e.id
                        AND jc.status IN (
                            'INSPECTION',
                            'QUOTE_SENT'
                        )
                    )
                    OR
                    (
                        e.role = 'mechanic'
                        AND jc.mechanic_id = e.id
                        AND jc.status = 'ON_BAY'
                    )
                )

            WHERE e.company_id = $1
              AND e.branch_id = $2
              AND e.is_active = true
              AND e.mapping_status = 'mapped'
              AND e.role IN ('advisor', 'mechanic')

            GROUP BY e.id, e.name, e.role
            ORDER BY e.role, e.name
            `,
            params
        );

        // 7. Latest gate event
        const gateResult = await client.query(
            `
            SELECT
                je.id AS event_id,
                je.event_type,
                jc.plate,
                je.at,
                je.metadata ->> 'source' AS source

            FROM ${DB_SCHEMA}.job_events je

            JOIN ${DB_SCHEMA}.job_cards jc
                ON jc.id = je.job_id
                AND jc.company_id = je.company_id

            WHERE je.company_id = $1
              AND jc.branch_id = $2
              AND je.event_type IN (
                  'vehicle_entry',
                  'vehicle_exit'
              )

            ORDER BY je.at DESC, je.id DESC
            LIMIT 1
            `,
            params
        );

        const activeJobs = Object.entries(stages)
            .filter(([key]) => key !== "COMPLETED")
            .reduce((total, [, count]) => total + count, 0);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Service dashboard fetched successfully",
            data: {
                company_id: companyId,
                branch_id: branchId,
                branch_name: branch.rows[0].name,

                date: daily.dashboard_date,

                total_active_jobs: activeJobs,
                stages,
                delivered_today: daily.delivered_today,

                bays: {
                    total_bays: bayResult.rows.length,
                    busy_bays: busyBays,
                    free_bays: bayResult.rows.length - busyBays,
                    data: bayResult.rows
                },

                advisor_workload: workloadResult.rows.filter(
                    employee => employee.role === "advisor"
                ),

                mechanic_workload: workloadResult.rows.filter(
                    employee => employee.role === "mechanic"
                ),

                gate: {
                    camera_online: null,
                    last_event: gateResult.rows[0] || null
                }
            }
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.statusCode || error.status || 500;

        if (status >= 500) {
            console.error("Service dashboard error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to fetch service dashboard"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// GET /api/jobs/:id/events
router.get("/:id/events", async (req, res) => {
    let client;

    try {
        const jobId = parseId(req.params.id);
        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        if (!jobId || !companyId || !branchId) {
            fail(
                400,
                "Valid job_id, company_id and branch_id are required"
            );
        }

        // Validate authenticated user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // Validate company access
        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"
        );

        // Validate manager or admin access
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
            `,
            [companyId, userId, branchId]
        );

        if (!access.rowCount) {
            fail(403, "Manager or admin access required");
        }

        // Fetch job card
        const jobResult = await client.query(
            `
            SELECT
                jc.*,
                b.name AS branch_name,
                a.name AS advisor_name,
                m.name AS mechanic_name

            FROM ${DB_SCHEMA}.job_cards jc

            JOIN ${DB_SCHEMA}.branches b
                ON b.id = jc.branch_id
                AND b.company_id = jc.company_id

            LEFT JOIN ${DB_SCHEMA}.employees a
                ON a.id = jc.advisor_id
                AND a.company_id = jc.company_id

            LEFT JOIN ${DB_SCHEMA}.employees m
                ON m.id = jc.mechanic_id
                AND m.company_id = jc.company_id

            WHERE jc.id = $1
              AND jc.company_id = $2
              AND jc.branch_id = $3
            `,
            [jobId, companyId, branchId]
        );

        if (!jobResult.rowCount) {
            fail(404, "Job card not found");
        }

        // Fetch chronological job events
        const events = await client.query(
            `
            SELECT
                je.id,
                je.event_type,
                je.from_status,
                je.to_status,
                je.user_id,
                je.employee_id,
                e.name AS employee_name,
                je.metadata,
                je.at

            FROM ${DB_SCHEMA}.job_events je

            LEFT JOIN ${DB_SCHEMA}.employees e
                ON e.id = je.employee_id
                AND e.company_id = je.company_id

            WHERE je.company_id = $1
              AND je.job_id = $2

            ORDER BY je.at ASC, je.id ASC
            `,
            [companyId, jobId]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Job card event history fetched successfully",
            data: {
                job: jobResult.rows[0],
                total_events: events.rows.length,
                events: events.rows
            }
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.statusCode || error.status || 500;

        if (status >= 500) {
            console.error("Job event history error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to fetch job event history"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});


// POST /api/jobs/:id/link-vehicle
router.post("/:id/link-vehicle", async (req, res) => {
    let client;

    try {
        const jobId = parseId(req.params.id);
        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);

        const serviceVehicleId = parseId(
            req.body?.service_vehicle_id
        );

        // Validate IDs
        if (
            !jobId ||
            !companyId ||
            !branchId ||
            !serviceVehicleId
        ) {
            fail(
                400,
                "Valid job_id, company_id, branch_id and service_vehicle_id are required"
            );
        }

        // Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // Validate company access
        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query("BEGIN");

        // Validate manager, admin or assigned advisor
        const job = await lockAuthorizedServiceJob(client, {
            companyId,
            branchId,
            jobId,
            userId,
            allowAdvisor: true
        });

        // Allow mapping before quotation is sent
        if (
            !["WAITING_ADVISOR", "INSPECTION"]
                .includes(job.status) ||
            job.exit_at
        ) {
            fail(
                409,
                "Vehicle details can only be linked before quotation is sent"
            );
        }

        // Prevent overwriting existing vehicle mapping
        if (job.service_vehicle_id !== null) {
            fail(
                409,
                "Job card is already linked to a service vehicle"
            );
        }

        // Find matching registered vehicle
        const vehicleResult = await client.query(
            `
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

            WHERE sv.id = $1
              AND sv.company_id = $2
              AND sv.branch_id = $3
              AND sv.plate = $4

            FOR SHARE OF sv
            `,
            [
                serviceVehicleId,
                companyId,
                branchId,
                job.plate
            ]
        );

        if (!vehicleResult.rowCount) {
            fail(
                404,
                "Matching registered vehicle not found for this job card"
            );
        }

        const vehicle = vehicleResult.rows[0];

        if (
            !vehicle.customer_name ||
            !vehicle.vehicle_model_name
        ) {
            fail(
                409,
                "Registered vehicle has incomplete customer or model details"
            );
        }

        // Update current job card
        const updated = await client.query(
            `
            UPDATE ${DB_SCHEMA}.job_cards

            SET service_vehicle_id = $1,
                customer_id = $2,
                model_id = $3,
                customer_name = $4,
                vehicle_model_name = $5,
                updated_at = NOW()

            WHERE id = $6
              AND company_id = $7
              AND branch_id = $8

            RETURNING *
            `,
            [
                vehicle.service_vehicle_id,
                vehicle.customer_id,
                vehicle.model_id,
                vehicle.customer_name,
                vehicle.vehicle_model_name,
                jobId,
                companyId,
                branchId
            ]
        );

        // Record vehicle mapping history
        await client.query(
            `
            INSERT INTO ${DB_SCHEMA}.job_events (
                company_id,
                job_id,
                event_type,
                from_status,
                to_status,
                user_id,
                employee_id,
                metadata
            )
            VALUES (
                $1,
                $2,
                'vehicle_linked',
                $3,
                $3,
                $4,
                $5,
                $6::jsonb
            )
            `,
            [
                companyId,
                jobId,
                job.status,
                userId,
                job.advisor_id,
                JSON.stringify({
                    plate: job.plate,
                    service_vehicle_id: vehicle.service_vehicle_id,
                    customer_id: vehicle.customer_id,
                    model_id: vehicle.model_id,
                    customer_name: vehicle.customer_name,
                    vehicle_model_name: vehicle.vehicle_model_name
                })
            ]
        );

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Service vehicle linked to job card successfully",
            data: updated.rows[0]
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.status || 500;

        if (status >= 500) {
            console.error("Link service vehicle error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to link service vehicle"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

// Validate report date
function isValidServiceReportDate(value) {
    if (
        typeof value !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value)
    ) {
        return false;
    }

    const date = new Date(`${value}T00:00:00Z`);

    return !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === value;
}


// GET /api/jobs/mechanic-performance
router.get("/mechanic-performance", async (req, res) => {

    let client;
    let transactionStarted = false;

    try {

        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        const mechanicId =
            req.query.mechanic_id === undefined
                ? null
                : parseId(req.query.mechanic_id);

        let fromDate = req.query.from_date;
        let toDate = req.query.to_date;

        // 1. Validate company and branch
        if (!companyId || !branchId) {
            fail(
                400,
                "Valid company_id and branch_id are required"
            );
        }

        if (
            req.query.mechanic_id !== undefined &&
            !mechanicId
        ) {
            fail(400, "Valid mechanic_id is required");
        }

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        client = await pool.connect();

        await client.query(`
            BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY
        `);

        transactionStarted = true;

        // 4. Validate admin or manager access
        const access = await client.query(`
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

        `, [companyId, userId, branchId]);

        if (!access.rowCount) {
            fail(
                403,
                "Manager or admin access required for this branch"
            );
        }

        // 5. Validate active branch
        const branch = await client.query(`
            SELECT id, name
            FROM ${DB_SCHEMA}.branches

            WHERE company_id = $1
                AND id = $2
                AND is_active = true

        `, [companyId, branchId]);

        if (!branch.rowCount) {
            fail(404, "Active branch not found");
        }

        // 6. Default report date to today in IST
        if (
            fromDate === undefined &&
            toDate === undefined
        ) {

            const todayResult = await client.query(`
                SELECT (
                    NOW() AT TIME ZONE 'Asia/Kolkata'
                )::date::text AS today
            `);

            fromDate = todayResult.rows[0].today;
            toDate = fromDate;
        }

        // 7. Validate date range
        if (
            !isValidServiceReportDate(fromDate) ||
            !isValidServiceReportDate(toDate) ||
            fromDate.startsWith("0000") ||
            toDate.startsWith("0000") ||
            fromDate > toDate
        ) {
            fail(
                400,
                "Valid report date range is required"
            );
        }

        const reportDays =
            (Date.parse(toDate) - Date.parse(fromDate))
            / 86400000 + 1;

        if (reportDays > 90) {
            fail(
                400,
                "Maximum report date range is 90 days"
            );
        }

        // 8. Fetch mechanic performance
        const result = await client.query(`

            WITH bounds AS (

                SELECT
                    (
                        $3::date::timestamp
                        AT TIME ZONE 'Asia/Kolkata'
                    ) AS start_at,

                    (
                        ($4::date + 1)::timestamp
                        AT TIME ZONE 'Asia/Kolkata'
                    ) AS end_at

            ),

            completed_jobs AS (

                SELECT DISTINCT
                    je.employee_id AS mechanic_id,
                    je.job_id,
                    jc.job_type

                FROM ${DB_SCHEMA}.job_events je

                JOIN ${DB_SCHEMA}.job_cards jc
                    ON jc.company_id = je.company_id
                    AND jc.id = je.job_id

                CROSS JOIN bounds b

                WHERE je.company_id = $1
                    AND jc.branch_id = $2

                    AND je.event_type = 'service_completed'

                    AND je.employee_id IS NOT NULL

                    AND je.at >= b.start_at
                    AND je.at < b.end_at

                    AND (
                        $5::integer IS NULL
                        OR je.employee_id = $5
                    )

            ),

            completed_work AS (

                SELECT
                    mechanic_id,

                    COUNT(*)::int AS completed_bikes,

                    COUNT(*) FILTER (
                        WHERE job_type = 'quick_repair'
                    )::int AS quick_repair,

                    COUNT(*) FILTER (
                        WHERE job_type = 'service'
                    )::int AS service,

                    COUNT(*) FILTER (
                        WHERE job_type = 'warranty'
                    )::int AS warranty,

                    COUNT(*) FILTER (
                        WHERE job_type = 'accidental'
                    )::int AS accidental,

                    COUNT(*) FILTER (
                        WHERE job_type IS NULL
                            OR job_type NOT IN (
                                'quick_repair',
                                'service',
                                'warranty',
                                'accidental'
                            )
                    )::int AS other

                FROM completed_jobs

                GROUP BY mechanic_id

            ),

            current_work AS (

                SELECT
                    mechanic_id,

                    COUNT(*)::int AS current_on_bay

                FROM ${DB_SCHEMA}.job_cards

                WHERE company_id = $1
                    AND branch_id = $2
                    AND status = 'ON_BAY'
                    AND exit_at IS NULL
                    AND mechanic_id IS NOT NULL

                    AND (
                        $5::integer IS NULL
                        OR mechanic_id = $5
                    )

                GROUP BY mechanic_id

            ),

            mechanic_scope AS (

                SELECT id AS mechanic_id

                FROM ${DB_SCHEMA}.employees

                WHERE company_id = $1
                    AND branch_id = $2
                    AND role = 'mechanic'

                UNION

                SELECT mechanic_id
                FROM completed_work

                UNION

                SELECT mechanic_id
                FROM current_work

            )

            SELECT

                e.id AS mechanic_id,

                e.name AS mechanic_name,

                e.is_active,

                COALESCE(
                    cw.completed_bikes, 0
                )::int AS completed_bikes,

                COALESCE(
                    ow.current_on_bay, 0
                )::int AS current_on_bay,

                COALESCE(
                    cw.quick_repair, 0
                )::int AS quick_repair,

                COALESCE(
                    cw.service, 0
                )::int AS service,

                COALESCE(
                    cw.warranty, 0
                )::int AS warranty,

                COALESCE(
                    cw.accidental, 0
                )::int AS accidental,

                COALESCE(
                    cw.other, 0
                )::int AS other

            FROM mechanic_scope ms

            JOIN ${DB_SCHEMA}.employees e
                ON e.id = ms.mechanic_id
                AND e.company_id = $1

            LEFT JOIN completed_work cw
                ON cw.mechanic_id = e.id

            LEFT JOIN current_work ow
                ON ow.mechanic_id = e.id

            WHERE (
                $5::integer IS NULL
                OR e.id = $5
            )

            ORDER BY
                completed_bikes DESC,
                e.name,
                e.id

        `, [
            companyId,
            branchId,
            fromDate,
            toDate,
            mechanicId
        ]);

        // 9. Validate selected mechanic
        if (mechanicId && !result.rowCount) {
            fail(
                404,
                "Mechanic not found for this branch"
            );
        }

        // 10. Calculate summary
        const summary = result.rows.reduce(

            (total, mechanic) => {

                total.completed_bikes += mechanic.completed_bikes;
                total.current_on_bay += mechanic.current_on_bay;
                total.quick_repair += mechanic.quick_repair;
                total.service += mechanic.service;
                total.warranty += mechanic.warranty;
                total.accidental += mechanic.accidental;
                total.other += mechanic.other;

                return total;
            },

            {
                total_mechanics: result.rows.length,
                completed_bikes: 0,
                current_on_bay: 0,
                quick_repair: 0,
                service: 0,
                warranty: 0,
                accidental: 0,
                other: 0
            }
        );

        await client.query("COMMIT");

        transactionStarted = false;

        // 11. Return response
        return res.status(200).json({

            success: true,

            message: "Mechanic performance fetched successfully",

            company_id: companyId,

            branch_id: branchId,

            branch_name: branch.rows[0].name,

            mechanic_id: mechanicId,

            from_date: fromDate,

            to_date: toDate,

            summary,

            data: result.rows

        });

    } catch (error) {

        if (client && transactionStarted) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        const status = error.status || 500;

        if (status >= 500) {
            console.error(
                "Mechanic performance error:",
                error
            );
        }

        return res.status(status).json({

            success: false,

            message: status >= 500
                ? "Failed to fetch mechanic performance"
                : error.message

        });

    } finally {

        client?.release();

    }
});

// GET /api/jobs/report
router.get("/report", async (req, res) => {

    let client;

    try {
        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        const fromDate = req.query.from_date;
        const toDate = req.query.to_date;

        if (!companyId || !branchId) {
            fail(
                400,
                "Valid company_id and branch_id are required"
            );
        }

        // Validate report date range
        if (
            !isValidServiceReportDate(fromDate) ||
            !isValidServiceReportDate(toDate) ||
            fromDate > toDate
        ) {
            fail(400, "Valid report date range is required");
        }

        const reportDays =
            (Date.parse(toDate) - Date.parse(fromDate)) /
            86400000 + 1;

        if (reportDays > 90) {
            fail(400, "Maximum report date range is 90 days");
        }

        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            fail(401, "Unauthenticated");
        }

        if (!(await assertCompanyAccess(req, res, companyId))) {
            return;
        }

        client = await pool.connect();

        await client.query(
            "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"
        );

        // Validate branch
        const branch = await client.query(
            `
            SELECT id, name
            FROM ${DB_SCHEMA}.branches
            WHERE company_id = $1
              AND id = $2
              AND is_active = true
            `,
            [companyId, branchId]
        );

        if (!branch.rowCount) {
            fail(404, "Active branch not found");
        }

        // Validate manager or admin access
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
            `,
            [companyId, userId, branchId]
        );

        if (!access.rowCount) {
            fail(403, "Manager or admin access required");
        }

        // Fetch date-wise report and summary
        const result = await client.query(
            `
            WITH bounds AS (
                SELECT
                    (
                        $3::date::timestamp
                        AT TIME ZONE 'Asia/Kolkata'
                    ) AS start_at,

                    (
                        ($4::date + 1)::timestamp
                        AT TIME ZONE 'Asia/Kolkata'
                    ) AS end_at
            ),

            days AS (
                SELECT GENERATE_SERIES(
                    $3::date::timestamp,
                    $4::date::timestamp,
                    INTERVAL '1 day'
                )::date AS report_date
            ),

            scoped_jobs AS (
                SELECT
                    id,
                    company_id,
                    entry_at,
                    exit_at
                FROM ${DB_SCHEMA}.job_cards
                WHERE company_id = $1
                  AND branch_id = $2
            ),

            activities AS (

                -- Vehicle arrivals
                SELECT
                    j.entry_at AS activity_at,
                    'entry'::text AS activity_type,
                    NULL::numeric AS amount,
                    NULL::numeric AS duration
                FROM scoped_jobs j
                CROSS JOIN bounds b
                WHERE j.entry_at >= b.start_at
                  AND j.entry_at < b.end_at

                UNION ALL

                -- Physical vehicle exits
                SELECT
                    j.exit_at AS activity_at,
                    'exit'::text AS activity_type,
                    NULL::numeric AS amount,

                    CASE
                        WHEN j.exit_at >= j.entry_at
                        THEN EXTRACT(
                            EPOCH FROM (
                                j.exit_at - j.entry_at
                            )
                        ) / 60
                        ELSE NULL
                    END AS duration

                FROM scoped_jobs j
                CROSS JOIN bounds b
                WHERE j.exit_at >= b.start_at
                  AND j.exit_at < b.end_at

                UNION ALL

                -- Vehicle handover and payment events
                SELECT
                    je.at AS activity_at,
                    je.event_type AS activity_type,

                    CASE
                        WHEN je.event_type = 'payment_received'
                        AND (
                            je.metadata ->> 'payment_amount'
                        ) ~ '^[0-9]{1,12}([.][0-9]{1,2})?$'

                        THEN (
                            je.metadata ->> 'payment_amount'
                        )::numeric

                        ELSE NULL
                    END AS amount,

                    NULL::numeric AS duration

                FROM ${DB_SCHEMA}.job_events je

                JOIN scoped_jobs j
                    ON j.id = je.job_id
                    AND j.company_id = je.company_id

                CROSS JOIN bounds b

                WHERE je.event_type IN (
                    'vehicle_handover',
                    'payment_received'
                )
                  AND je.at >= b.start_at
                  AND je.at < b.end_at
            )

            SELECT
                TO_CHAR(
                    d.report_date,
                    'YYYY-MM-DD'
                ) AS date,

                GROUPING(d.report_date) = 1 AS is_summary,

                COUNT(*) FILTER (
                    WHERE a.activity_type = 'entry'
                )::int AS vehicles_entered,

                COUNT(*) FILTER (
                    WHERE a.activity_type = 'vehicle_handover'
                )::int AS vehicles_delivered,

                COUNT(*) FILTER (
                    WHERE a.activity_type = 'exit'
                )::int AS vehicles_exited,

                COUNT(*) FILTER (
                    WHERE a.activity_type = 'payment_received'
                )::int AS payments_confirmed,

                ROUND(
                    COALESCE(
                        SUM(a.amount) FILTER (
                            WHERE a.activity_type = 'payment_received'
                        ),
                        0
                    ),
                    2
                )::text AS total_payment_amount,

                ROUND(
                    AVG(a.duration),
                    2
                )::text AS average_workshop_minutes,

                COUNT(*) FILTER (
                    WHERE a.activity_type = 'payment_received'
                      AND a.amount IS NULL
                )::int AS invalid_payment_events

            FROM days d

            LEFT JOIN activities a
                ON (
                    a.activity_at AT TIME ZONE 'Asia/Kolkata'
                )::date = d.report_date

            GROUP BY GROUPING SETS (
                (d.report_date),
                ()
            )

            ORDER BY
                GROUPING(d.report_date) DESC,
                d.report_date
            `,
            [
                companyId,
                branchId,
                fromDate,
                toDate
            ]
        );

        const summaryRow = result.rows.find(
            row => row.is_summary
        );

        const {
            date: summaryDate,
            is_summary,
            ...summary
        } = summaryRow;

        const daily = result.rows
            .filter(row => !row.is_summary)
            .map(({ is_summary, ...row }) => row);

        await client.query("COMMIT");

        return res.status(200).json({
            success: true,
            message: "Service report fetched successfully",
            data: {
                company_id: companyId,
                branch_id: branchId,
                branch_name: branch.rows[0].name,
                from_date: fromDate,
                to_date: toDate,
                summary,
                daily
            }
        });

    } catch (error) {
        if (client) {
            await client.query("ROLLBACK").catch(console.error);
        }

        const status = error.status || 500;

        if (status >= 500) {
            console.error("Service report error:", error);
        }

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Failed to fetch service report"
                : error.message
        });

    } finally {
        if (client) {
            client.release();
        }
    }
});

export default router;