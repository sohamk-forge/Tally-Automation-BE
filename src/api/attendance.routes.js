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

import {
    overrideAttendance,
    removeAttendanceOverride
} from "../services/attendanceOverride.service.js";

const router = express.Router();

function parseId(value) {

    if (
        !["number", "string"].includes(typeof value) ||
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

// Validate user and company access
async function authorize(req, res, companyId) {

    const userId = req.session
        ? parseId(await resolveUserId(req))
        : null;

    if (!userId) {

        res.status(401).json({
            success: false,
            message: "Unauthenticated user"
        });

        return null;
    }

    if (!(await assertCompanyAccess(
        req,
        res,
        companyId
    ))) {
        return null;
    }

    const access = await pool.query(`

        SELECT 1

        FROM app_test.member_roles mr

        JOIN app_test.roles r
            ON r.company_id = mr.company_id
            AND r.id = mr.role_id

        JOIN app_test.company_members cm
            ON cm.company_id = mr.company_id
            AND cm.user_id = mr.user_id

        WHERE mr.company_id = $1
            AND mr.user_id = $2
            AND mr.revoked_at IS NULL
            AND r.is_active = true
            AND cm.is_it_team = false
            AND r.key IN ('admin', 'manager')

        LIMIT 1

    `, [companyId, userId]);

    if (!access.rowCount) {

        res.status(403).json({
            success: false,
            message: "Manager or admin access required"
        });

        return null;
    }

    return userId;
}

// GET /api/attendance/status
router.get("/status", async (req, res) => {

    try {

        const companyId = parseId(
            req.query.company_id
        );

        if (!companyId) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        const userId = await authorize(
            req,
            res,
            companyId
        );

        if (!userId) return;

        const freshness = await getAttendanceFreshness({
            pool,
            companyId
        });

        return res.json({

            success: true,

            message: "Attendance status fetched successfully",

            data: {

                company_id: companyId,

                attendance_date:
                    freshness.attendance_date ?? null,

                is_fresh:
                    freshness.is_fresh,

                freshness_status:
                    freshness.freshness_status,

                sync_status:
                    freshness.sync_status ?? null,

                last_synced_at:
                    freshness.last_synced_at ?? null,

                last_attempt_at:
                    freshness.last_attempt_at ?? null,

                records_synced:
                    freshness.records_synced ?? null,

                minutes_since_last_sync:
                    freshness.minutes_since_last_sync ?? null,

                freshness_threshold_minutes:
                    freshness.freshness_threshold_minutes ?? null,

                reason:
                    freshness.reason

            }

        });

    } catch (error) {

        console.error("[Attendance Status]", error);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch attendance status"
        });
    }
});

// POST /api/attendance/override
router.post("/override", async (req, res) => {

    try {

        const {
            company_id,
            employee_id,
            attendance_date,
            status,
            reason
        } = req.body ?? {};

        const companyId = parseId(company_id);
        const employeeId = parseId(employee_id);

        // Validate IDs
        if (!companyId || !employeeId) {

            return res.status(400).json({
                success: false,
                message:
                    "Valid company_id and employee_id are required"
            });
        }

        // Validate attendance status
        if (![
            "present",
            "absent",
            "checked_out"
        ].includes(status)) {

            return res.status(400).json({
                success: false,
                message: "Invalid attendance status"
            });
        }

        // Validate reason
        if (
            typeof reason !== "string" ||
            !reason.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Override reason is required"
            });
        }

        // Resolve authenticated user
        const userId = await authorize(
            req,
            res,
            companyId
        );

        if (!userId) return;

        // Get current Indian attendance date
        const dateResult = await pool.query(`

            SELECT (
                (NOW() AT TIME ZONE 'Asia/Kolkata')::date
            )::text AS today

        `);

        const today = dateResult.rows[0].today;

        const attendanceDate =
            attendance_date ?? today;

        // Allow today's attendance override only
        if (attendanceDate !== today) {

            return res.status(400).json({
                success: false,
                message:
                    "Attendance override is allowed only for today"
            });
        }

        // Execute existing override service
        const result = await overrideAttendance({

            pool,

            companyId,

            employeeId,

            attendanceDate,

            status,

            reason: reason.trim(),

            performedBy: userId

        });

        return res.json({

            success: true,

            message: "Attendance overridden successfully",

            data: result?.data ?? result

        });

    } catch (error) {

        const errorStatuses = {

            "Employee not found": 404,

            "Employee is inactive": 409,

            "User does not belong to this company": 403,

            "User is not authorized to override attendance": 403,

            "Invalid attendance status": 400,

            "Override reason is required": 400

        };

        const statusCode = errorStatuses[error.message];

        if (statusCode) {

            return res.status(statusCode).json({
                success: false,
                message: error.message
            });
        }

        console.error("[Attendance Override]", error);

        return res.status(500).json({
            success: false,
            message: "Failed to override attendance"
        });
    }
});

// POST /api/attendance/override/remove
router.post("/override/remove", async (req, res) => {

    try {

        const {
            company_id,
            employee_id,
            attendance_date,
            reason
        } = req.body ?? {};

        const companyId = parseId(company_id);
        const employeeId = parseId(employee_id);

        // 1. Validate IDs
        if (!companyId || !employeeId) {

            return res.status(400).json({
                success: false,
                message:
                    "Valid company_id and employee_id are required"
            });
        }

        // 2. Validate reason
        if (
            typeof reason !== "string" ||
            !reason.trim()
        ) {

            return res.status(400).json({
                success: false,
                message:
                    "Override removal reason is required"
            });
        }

        // 3. Validate authenticated user
        const userId = await authorize(
            req,
            res,
            companyId
        );

        if (!userId) return;

        // 4. Get today's attendance date
        const dateResult = await pool.query(`
            SELECT (
                (NOW() AT TIME ZONE 'Asia/Kolkata')::date
            )::text AS today
        `);

        const today = dateResult.rows[0].today;

        const attendanceDate =
            attendance_date ?? today;

        // 5. Validate attendance date
        if (attendanceDate !== today) {

            return res.status(400).json({
                success: false,
                message:
                    "Attendance override removal is allowed only for today"
            });
        }

        // 6. Execute existing service
        const result = await removeAttendanceOverride({

            pool,

            companyId,

            employeeId,

            attendanceDate,

            reason: reason.trim(),

            performedBy: userId

        });

        return res.status(200).json({
    ...result,
    data: {
        ...result.data,
        attendance_date: attendanceDate
    }
    });

    } catch (error) {

        const errorStatuses = {

            "Employee not found": 404,

            "Attendance record not found": 404,

            "No active manual attendance override": 409,

            "User is not authorized to remove attendance override": 403,

            "Override removal reason is required": 400

        };

        const statusCode =
            errorStatuses[error.message];

        if (statusCode) {

            return res.status(statusCode).json({
                success: false,
                message: error.message
            });
        }

        console.error(
            "[Attendance Override Removal]",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Failed to remove attendance override"
        });
    }
});

export default router;