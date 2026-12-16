// Manual attendance override service

const ALLOWED_STATUSES = [
    "present",
    "absent",
    "checked_out"
];


// Validate attendance date
function validateDate(date) {

    if (
        typeof date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date)
    ) {
        throw new Error(
            "Attendance date must be YYYY-MM-DD"
        );
    }

    const parsed = new Date(`${date}T00:00:00Z`);

    if (
        Number.isNaN(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== date
    ) {
        throw new Error("Invalid attendance date");
    }
}


// Manual attendance override
export async function overrideAttendance({
    pool,
    companyId,
    employeeId,
    attendanceDate,
    status,
    reason,
    performedBy
}) {

    // Validate IDs
    for (const id of [
        companyId,
        employeeId,
        performedBy
    ]) {

        if (!Number.isInteger(id) || id <= 0) {
            throw new Error("Invalid ID");
        }
    }

    validateDate(attendanceDate);


    // Validate attendance status
    if (!ALLOWED_STATUSES.includes(status)) {

        throw new Error(
            "Invalid attendance status"
        );
    }


    // Validate reason
    if (
        typeof reason !== "string" ||
        !reason.trim()
    ) {

        throw new Error(
            "Override reason is required"
        );
    }

    reason = reason.trim();

    const client = await pool.connect();

    try {

        await client.query("BEGIN");


        // Coordinate with biometric synchronization
        await client.query(`
            SELECT pg_advisory_xact_lock(
                8241, $1::integer
            )
        `, [companyId]);


        // Validate manager company membership
        const memberResult = await client.query(`
            SELECT role, is_it_team
            FROM app_test.company_members
            WHERE company_id = $1
              AND user_id = $2
        `, [
            companyId,
            performedBy
        ]);

        if (memberResult.rowCount === 0) {

            throw new Error(
                "User does not belong to this company"
            );
        }


        
        const member = memberResult.rows[0];

        if (member.is_it_team) {
    throw new Error(
        "User is not authorized to override attendance"
    );
}


        // Validate employee
        const employeeResult = await client.query(`
            SELECT id, name, is_active , branch_id, mapping_status
            FROM app_test.employees
            WHERE company_id = $1
              AND id = $2
        `, [
            companyId,
            employeeId
        ]);

        if (employeeResult.rowCount === 0) {

            throw new Error("Employee not found");
        }

        if (!employeeResult.rows[0].is_active) {

            throw new Error("Employee is inactive");
        }
        
        const employee = employeeResult.rows[0];

const access = await client.query(`
    SELECT 1
    FROM app_test.member_roles mr

    JOIN app_test.roles r
        ON r.company_id = mr.company_id
        AND r.id = mr.role_id

    WHERE mr.company_id = $1
        AND mr.user_id = $2
        AND mr.revoked_at IS NULL
        AND r.is_active = true

        AND (
            (
                r.key = 'admin'
                AND mr.branch_id IS NULL
            )
            OR
            (
                r.key = 'manager'
                AND $3::integer IS NOT NULL
                AND $4::text = 'mapped'
                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = $3
                )
            )
        )
    LIMIT 1
`, [
    companyId,
    performedBy,
    employee.branch_id,
    employee.mapping_status
]);

if (!access.rowCount) {
    throw new Error(
        "User is not authorized to override attendance"
    );
}

        // Get previous attendance
        const existingResult = await client.query(`
            SELECT *
            FROM app_test.employee_attendance
            WHERE company_id = $1
              AND employee_id = $2
              AND attendance_date = $3
            FOR UPDATE
        `, [
            companyId,
            employeeId,
            attendanceDate
        ]);

        const existing = existingResult.rows[0];

        const previousStatus =
            existing?.attendance_status || null;

        const isPresent = status === "present";


        // Insert or update manual attendance
        const attendanceResult = await client.query(`
            INSERT INTO app_test.employee_attendance (
                company_id,
                employee_id,
                attendance_date,
                attendance_status,
                is_present,
                source,
                is_manual_override,
                overridden_by,
                overridden_at,
                override_reason
            )

            VALUES (
                $1, $2, $3, $4, $5,
                'manual', true, $6, NOW(), $7
            )

            ON CONFLICT (
                company_id,
                employee_id,
                attendance_date
            )

            DO UPDATE SET
                attendance_status =
                    EXCLUDED.attendance_status,

                is_present =
                    EXCLUDED.is_present,

                source = 'manual',

                is_manual_override = true,

                overridden_by =
                    EXCLUDED.overridden_by,

                overridden_at = NOW(),

                override_reason =
                    EXCLUDED.override_reason,

                updated_at = NOW()

            RETURNING *
        `, [
            companyId,
            employeeId,
            attendanceDate,
            status,
            isPresent,
            performedBy,
            reason
        ]);


        // Create manual override audit log
        await client.query(`
            INSERT INTO app_test.attendance_logs (
                company_id,
                employee_id,
                attendance_date,
                action,
                previous_status,
                new_status,
                source,
                reason,
                performed_by,
                metadata
            )

            VALUES (
                $1, $2, $3,
                'manual_override',
                $4, $5,
                'manual',
                $6, $7, $8::jsonb
            )
        `, [
            companyId,
            employeeId,
            attendanceDate,
            previousStatus,
            status,
            reason,
            performedBy,
            JSON.stringify({
                previous_source:
                    existing?.source || null,

                previous_manual_override:
                    existing?.is_manual_override || false
            })
        ]);


        await client.query("COMMIT");

        return {
            success: true,
            message:
                "Employee attendance overridden successfully",

            data: attendanceResult.rows[0]
        };

    } catch (error) {

        await client.query("ROLLBACK");

        throw error;

    } finally {

        client.release();
    }
}

export async function removeAttendanceOverride({
    pool,
    companyId,
    employeeId,
    attendanceDate,
    reason,
    performedBy
}) {

    // Validate IDs
    for (const id of [
        companyId,
        employeeId,
        performedBy
    ]) {
        if (!Number.isInteger(id) || id <= 0) {
            throw new Error("Invalid ID");
        }
    }

    validateDate(attendanceDate);

    if (
        typeof reason !== "string" ||
        !reason.trim()
    ) {
        throw new Error(
            "Override removal reason is required"
        );
    }

    reason = reason.trim();

    const client = await pool.connect();

    try {

        await client.query("BEGIN");

        // Coordinate with biometric synchronization
        await client.query(`
            SELECT pg_advisory_xact_lock(
                8241, $1::integer
            )
        `, [companyId]);


        // Validate employee
const employeeResult = await client.query(`
    SELECT id, branch_id, mapping_status
    FROM app_test.employees
    WHERE company_id = $1
    AND id = $2
`, [companyId, employeeId]);

if (!employeeResult.rowCount) {
    throw new Error("Employee not found");
}

const employee = employeeResult.rows[0];

// Validate company and branch authorization
const access = await client.query(`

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

        AND (
            (
                r.key = 'admin'
                AND mr.branch_id IS NULL
            )
            OR
            (
                r.key = 'manager'
                AND $3::integer IS NOT NULL
                AND $4::text = 'mapped'
                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = $3
                )
            )
        )

    LIMIT 1

`, [
    companyId,
    performedBy,
    employee.branch_id,
    employee.mapping_status
]);

if (!access.rowCount) {
    throw new Error(
        "User is not authorized to remove attendance override"
    );
}


        // Find existing attendance record
        const existingResult = await client.query(`
            SELECT *
            FROM app_test.employee_attendance
            WHERE company_id = $1
              AND employee_id = $2
              AND attendance_date = $3
            FOR UPDATE
        `, [
            companyId,
            employeeId,
            attendanceDate
        ]);

        const existing = existingResult.rows[0];

        if (!existing) {
            throw new Error(
                "Attendance record not found"
            );
        }

        if (!existing.is_manual_override) {
            throw new Error(
                "No active manual attendance override"
            );
        }


        // Remove manual override
        const result = await client.query(`
            UPDATE app_test.employee_attendance
            SET
                attendance_status = 'unknown',
                is_present = false,
                source = 'biometric',
                is_manual_override = false,
                overridden_by = NULL,
                overridden_at = NULL,
                override_reason = NULL,
                updated_at = NOW()
            WHERE company_id = $1
              AND employee_id = $2
              AND attendance_date = $3
            RETURNING *
        `, [
            companyId,
            employeeId,
            attendanceDate
        ]);


        // Record override removal
        await client.query(`
            INSERT INTO app_test.attendance_logs (
                company_id,
                employee_id,
                attendance_date,
                action,
                previous_status,
                new_status,
                source,
                reason,
                performed_by,
                metadata
            )
            VALUES (
                $1, $2, $3,
                'override_removed',
                $4, 'unknown',
                'manual',
                $5, $6, $7::jsonb
            )
        `, [
            companyId,
            employeeId,
            attendanceDate,
            existing.attendance_status,
            reason,
            performedBy,
            JSON.stringify({
                previous_overridden_by:
                    existing.overridden_by,

                previous_override_reason:
                    existing.override_reason,

                previous_overridden_at:
                    existing.overridden_at
            })
        ]);

        await client.query("COMMIT");

        return {
            success: true,
            message:
                "Manual attendance override removed successfully",
            data: result.rows[0]
        };

    } catch (error) {

        await client.query("ROLLBACK");

        throw error;

    } finally {

        client.release();
    }
}