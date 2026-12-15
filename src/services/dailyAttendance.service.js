import {
    downloadInOutPunchData
} from "./etimeoffice.service.js";


// Convert dd/MM/yyyy into yyyy-MM-dd
function parseAttendanceDate(value) {

    const match = String(value || "").match(
        /^(\d{2})\/(\d{2})\/(\d{4})$/
    );

    if (!match) {
        throw new Error(
            `Invalid attendance date: ${value}`
        );
    }

    const [, day, month, year] = match;

    const formatted = `${year}-${month}-${day}`;

    const date = new Date(
        `${formatted}T00:00:00Z`
    );

    if (
        Number.isNaN(date.getTime()) ||
        date.toISOString().slice(0, 10) !== formatted
    ) {
        throw new Error(
            `Invalid attendance date: ${value}`
        );
    }

    return formatted;
}


// Convert attendance time into timestamp
function parseAttendanceTime(date, time) {

    if (
        time == null ||
        time === "" ||
        time === "--:--"
    ) {
        return null;
    }

    if (
        typeof time !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    ) {
        throw new Error(
            `Invalid attendance time: ${time}`
        );
    }

    return new Date(
        `${date}T${time}:00+05:30`
    ).toISOString();
}


// Determine employee attendance status
function getAttendanceStatus(
    firstIn,
    lastOut,
    vendorStatus
) {

    const status = String(
        vendorStatus ?? ""
    ).trim().toUpperCase();

    // Employee has punched IN but not OUT
    if (
        status === "P" &&
        firstIn &&
        !lastOut
    ) {
        return "present";
    }

    // Employee has punched IN and OUT
    if (
        status === "P" &&
        firstIn &&
        lastOut &&
        new Date(lastOut) >= new Date(firstIn)
    ) {
        return "checked_out";
    }

    // Missing punches, weekly off,
    // conflicting status or unknown status
    return "unknown";
}

// Main daily attendance synchronization
export async function syncDailyAttendance({
    pool,
    companyId,
    date,
    fetchAttendance = downloadInOutPunchData
}) {

    if (
        !Number.isInteger(companyId) ||
        companyId <= 0
    ) {
        throw new Error("Invalid company ID");
    }

    const attendanceDate = parseAttendanceDate(date);

    const client = await pool.connect();

    let lockAcquired = false;
    let transactionStarted = false;
    let stateInitialized = false;
    let destroyClient = false;

    try {

        // Prevent simultaneous attendance sync
        const lockResult = await client.query(`
            SELECT pg_try_advisory_lock(
                8241, $1::integer
            ) AS locked
        `, [companyId]);

        lockAcquired = lockResult.rows[0].locked;

        if (!lockAcquired) {
            return {
                success: false,
                message: "Synchronization already running"
            };
        }

        // Initialize attendance synchronization state
await client.query(`
    INSERT INTO app_test.attendance_sync_state (
        company_id
    )
    VALUES ($1)

    ON CONFLICT (company_id)
    DO NOTHING
`, [companyId]);

stateInitialized = true;


// Mark daily attendance synchronization as processing
await client.query(`
    UPDATE app_test.attendance_sync_state

    SET
        daily_sync_status = 'processing',
        daily_last_attempt_at = NOW(),
        daily_error_message = NULL,
        updated_at = NOW()

    WHERE company_id = $1
`, [companyId]);

        // Pull daily IN/OUT records
        const response = await fetchAttendance({
            empcode: "ALL",
            fromDate: date,
            toDate: date
        });

        if (
            response?.Error !== false ||
            !Array.isArray(response.InOutPunchData)
        ) {
            throw new Error(
                "Invalid E-TimeOffice attendance response"
            );
        }

        const records = response.InOutPunchData;

        let created = 0;
        let updated = 0;
        let unchanged = 0;
        let manualOverridesSkipped = 0;
        let unknownEmployeesSkipped = 0;
        let logsCreated = 0;

        const processedEmployees = new Set();


        await client.query("BEGIN");

        transactionStarted = true;


        for (const record of records) {

            const deviceCode =
                typeof record.Empcode === "string"
                    ? record.Empcode.trim()
                    : "";

            if (!deviceCode) {
                throw new Error(
                    "Employee device code is missing"
                );
            }

            const recordDate = parseAttendanceDate(
                record.DateString
            );

            if (recordDate !== attendanceDate) {
                throw new Error(
                    "Unexpected attendance record date"
                );
            }

            if (processedEmployees.has(deviceCode)) {
                throw new Error(
                    "Duplicate daily attendance record"
                );
            }

            processedEmployees.add(deviceCode);


            // Find imported employee
            const employeeResult = await client.query(`
                SELECT id
                FROM app_test.employees
                WHERE company_id = $1
                  AND device_code = $2
            `, [
                companyId,
                deviceCode
            ]);

            if (employeeResult.rowCount === 0) {

                unknownEmployeesSkipped++;

                continue;
            }

            const employeeId =
                employeeResult.rows[0].id;


            // Parse IN and OUT timestamps
            const firstIn = parseAttendanceTime(
                recordDate,
                record.INTime
            );

            const lastOut = parseAttendanceTime(
                recordDate,
                record.OUTTime
            );

            const status = getAttendanceStatus(
                firstIn,
                lastOut,
                record.Status
            );

            const isPresent = status === "present";

            const lastPunch = [firstIn, lastOut]
                .filter(Boolean)
                .sort()
                .at(-1) || null;


            // Lock existing daily attendance record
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
                recordDate
            ]);

            const existing = existingResult.rows[0];


            // Preserve manager's manual override
            if (existing?.is_manual_override) {

                manualOverridesSkipped++;

                continue;
            }


            // Insert or update daily attendance
            const result = await client.query(`
                INSERT INTO app_test.employee_attendance AS ea (
                    company_id,
                    employee_id,
                    attendance_date,
                    first_in_at,
                    last_out_at,
                    last_punch_at,
                    attendance_status,
                    is_present,
                    source,
                    is_manual_override
                )
                VALUES (
                    $1, $2, $3, $4, $5,
                    $6, $7, $8, 'biometric', false
                )

                ON CONFLICT (
                    company_id,
                    employee_id,
                    attendance_date
                )

                DO UPDATE SET
                    first_in_at = EXCLUDED.first_in_at,
                    last_out_at = EXCLUDED.last_out_at,
                    last_punch_at = EXCLUDED.last_punch_at,
                    attendance_status =
                        EXCLUDED.attendance_status,
                    is_present = EXCLUDED.is_present,
                    source = 'biometric',
                    updated_at = NOW()

                WHERE ea.is_manual_override = false

                AND (
                    ea.first_in_at
                        IS DISTINCT FROM EXCLUDED.first_in_at

                    OR ea.last_out_at
                        IS DISTINCT FROM EXCLUDED.last_out_at

                    OR ea.last_punch_at
                        IS DISTINCT FROM EXCLUDED.last_punch_at

                    OR ea.attendance_status
                        IS DISTINCT FROM EXCLUDED.attendance_status

                    OR ea.is_present
                        IS DISTINCT FROM EXCLUDED.is_present
                )

                RETURNING id
            `, [
                companyId,
                employeeId,
                recordDate,
                firstIn,
                lastOut,
                lastPunch,
                status,
                isPresent
            ]);


            // No changes in attendance
            if (result.rowCount === 0) {

                unchanged++;

                continue;
            }

            if (existing) {
                updated++;
            } else {
                created++;
            }


            // Create attendance audit log
            await client.query(`
                INSERT INTO app_test.attendance_logs (
                    company_id,
                    employee_id,
                    attendance_date,
                    action,
                    previous_status,
                    new_status,
                    source,
                    metadata
                )
                VALUES (
                    $1, $2, $3,
                    'biometric_sync',
                    $4, $5,
                    'biometric',
                    $6::jsonb
                )
            `, [
                companyId,
                employeeId,
                recordDate,
                existing?.attendance_status || null,
                status,
                JSON.stringify({
                    vendor_status: record.Status,
                    in_time: record.INTime,
                    out_time: record.OUTTime
                })
            ]);

            logsCreated++;
        }
  
        // Update daily attendance synchronization state
await client.query(`
    UPDATE app_test.attendance_sync_state

    SET
        daily_attendance_date = $2,
        daily_last_synced_at = NOW(),
        daily_sync_status = 'success',
        daily_records_synced = $3,
        daily_error_message = NULL,
        updated_at = NOW()

    WHERE company_id = $1
`, [
    companyId,
    attendanceDate,
    created + updated + unchanged
]);

        await client.query("COMMIT");

        transactionStarted = false;

        return {
            success: true,
            message: "Daily attendance synchronized successfully",
            data: {
                company_id: companyId,
                attendance_date: attendanceDate,
                records_received: records.length,
                attendance_created: created,
                attendance_updated: updated,
                unchanged_records: unchanged,
                manual_overrides_skipped:
                    manualOverridesSkipped,
                unknown_employees_skipped:
                    unknownEmployeesSkipped,
                logs_created: logsCreated
            }
        };

    } catch (error) {

    // Rollback failed attendance transaction
    if (transactionStarted) {

        try {

            await client.query("ROLLBACK");

            transactionStarted = false;

        } catch (rollbackError) {

            destroyClient = true;

            console.error(
                "Daily attendance rollback failed:",
                rollbackError.message
            );
        }
    }

    // Store daily synchronization failure
    if (
        lockAcquired &&
        stateInitialized &&
        !destroyClient
    ) {

        try {

            await client.query(`
                UPDATE app_test.attendance_sync_state

                SET
                    daily_sync_status = 'failed',
                    daily_error_message = $2,
                    updated_at = NOW()

                WHERE company_id = $1
            `, [
                companyId,
                String(
                    error.message ||
                    "Unknown daily synchronization error"
                ).slice(0, 1000)
            ]);

        } catch (stateError) {

            console.error(
                "Failed to update daily sync state:",
                stateError.message
            );
        }
    }

    throw error;

} finally {

    // Release attendance synchronization lock
    if (lockAcquired && !destroyClient) {

        try {

            const unlockResult = await client.query(`
                SELECT pg_advisory_unlock(
                    8241, $1::integer
                ) AS unlocked
            `, [companyId]);

            if (
                unlockResult.rows[0].unlocked !== true
            ) {
                destroyClient = true;
            }

        } catch (unlockError) {

            destroyClient = true;

            console.error(
                "Failed to release attendance lock:",
                unlockError.message
            );
        }
    }

    client.release(destroyClient);
}
}