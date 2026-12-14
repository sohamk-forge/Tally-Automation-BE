import {
    downloadLastPunchData
} from "./etimeoffice.service.js";

// ============================================
// Configuration
// ============================================

const DB_SCHEMA = "app_test";

const ATTENDANCE_LOCK_NAMESPACE = 8241;

const CURSOR_PATTERN =
    /^(0[1-9]|1[0-2])(\d{4})\$(\d+)$/;

// ============================================
// Validate company ID
// ============================================

function isValidId(value) {

    return (
        Number.isInteger(value) &&
        value > 0 &&
        value <= 2147483647
    );
}

// ============================================
// Validate and parse synchronization cursor
// ============================================

function getCursorParts(cursor) {

    const match = String(cursor ?? "")
        .trim()
        .match(CURSOR_PATTERN);

    if (!match) {
        throw new Error("Invalid cursor format");
    }

    return {
        month: Number(match[1]),
        year: Number(match[2]),
        recordId: BigInt(match[3])
    };
}

// ============================================
// Prevent cursor regression
// ============================================

function validateCursorProgression(
    previousRecord,
    nextRecord
) {

    const previous = getCursorParts(previousRecord);

    const next = getCursorParts(nextRecord);

    const previousPeriod =
        previous.year * 12 + previous.month;

    const nextPeriod =
        next.year * 12 + next.month;

    if (
        nextPeriod < previousPeriod ||
        (
            nextPeriod === previousPeriod &&
            next.recordId < previous.recordId
        )
    ) {
        throw new Error(
            "MaxRecord cursor regression detected"
        );
    }
}

// ============================================
// Resolve next synchronization cursor
// ============================================

function resolveMaxRecord(response, lastRecord) {

    const records = response.PunchData;

    const returnedMaxRecord = String(
        response.MaxRecord ?? ""
    ).trim();

    // E-TimeOffice returns "0" when no new
    // biometric punch records are available.

    if (
        records.length === 0 &&
        returnedMaxRecord === "0"
    ) {
        return lastRecord;
    }

    // Reject invalid cursor values.

    if (!CURSOR_PATTERN.test(returnedMaxRecord)) {

        throw new Error(
            "Invalid MaxRecord cursor"
        );
    }

    // Prevent cursor from moving backwards.

    validateCursorProgression(
        lastRecord,
        returnedMaxRecord
    );

    // Do not advance the cursor without records.

    if (records.length === 0) {
        return lastRecord;
    }

    return returnedMaxRecord;
}

// ============================================
// Parse and validate biometric punch date
// ============================================

function parsePunchDate(value) {

    const match = String(value ?? "").match(
        /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/
    );

    if (!match) {
        throw new Error(
            `Invalid punch date: ${value}`
        );
    }

    const [
        ,
        day,
        month,
        year,
        hour,
        minute,
        second
    ] = match;

    const formatted =
        `${year}-${month}-${day}T${hour}:${minute}:${second}`;

    const validationDate = new Date(
        `${formatted}Z`
    );

    // Strict calendar date validation.

    if (
        Number.isNaN(validationDate.getTime()) ||
        validationDate.toISOString().slice(0, 19)
            !== formatted
    ) {
        throw new Error(
            `Invalid punch date: ${value}`
        );
    }

    // Convert IST to UTC for PostgreSQL.
    // Assumes vendor timestamps are in IST.

    const punchedAt = new Date(
        `${formatted}+05:30`
    );

    return punchedAt.toISOString();
}

// ============================================
// Validate individual biometric punch
// ============================================

function validatePunch(record) {

    if (
        !record ||
        typeof record !== "object"
    ) {
        throw new Error("Invalid punch record");
    }

    const deviceCode =
        typeof record.Empcode === "string"
            ? record.Empcode.trim()
            : "";

    const employeeName =
        typeof record.Name === "string"
            ? record.Name.trim()
            : "";

    const sourceRecordId = String(
        record.ID ?? ""
    ).trim();

    const sourceTable = String(
        record.Table ?? ""
    ).trim();

    if (!deviceCode) {
        throw new Error(
            "Employee device code is required"
        );
    }

    if (!employeeName) {
        throw new Error(
            "Employee name is required"
        );
    }

    if (
        !sourceRecordId ||
        !/^\d+$/.test(sourceRecordId)
    ) {
        throw new Error(
            "Invalid source record ID"
        );
    }

    if (!sourceTable) {
        throw new Error(
            "Source table is required"
        );
    }

    if (
        typeof record.ID === "number" &&
        !Number.isSafeInteger(record.ID)
    ) {
        throw new Error(
            "Unsafe source record ID"
        );
    }

    const punchedAt = parsePunchDate(
        record.PunchDate
    );

    const machineId =
        record.mcid == null
            ? null
            : String(record.mcid);

    const punchFlag =
        record.M_Flag == null
            ? null
            : String(record.M_Flag);

    return {
        deviceCode,
        employeeName,
        sourceRecordId,
        sourceTable,
        punchedAt,
        machineId,
        punchFlag
    };
}

// ============================================
// Main attendance synchronization service
// ============================================

export async function syncAttendance({

    pool,

    companyId,

    initialLastRecord,

    fetchPunches = downloadLastPunchData

}) {

    companyId = Number(companyId);

    if (!isValidId(companyId)) {

        throw new Error(
            "Valid company ID is required"
        );
    }

    if (!pool || typeof pool.connect !== "function") {

        throw new Error(
            "Database pool is required"
        );
    }

    if (typeof fetchPunches !== "function") {

        throw new Error(
            "Valid punch fetch function is required"
        );
    }

    const client = await pool.connect();

    let lockAcquired = false;

    let transactionStarted = false;

    let destroyClient = false;

    let stateInitialized = false;

    let employeesCreated = 0;

    let punchesInserted = 0;

    let duplicatePunches = 0;

    // Cache employee IDs to reduce database queries.

    const employeeCache = new Map();

    try {

        // ========================================
        // 1. Prevent simultaneous synchronization
        // ========================================

        const lockResult = await client.query(`
            SELECT pg_try_advisory_lock(
                $1::integer,
                $2::integer
            ) AS locked
        `, [
            ATTENDANCE_LOCK_NAMESPACE,
            companyId
        ]);

        lockAcquired =
            lockResult.rows[0].locked === true;

        if (!lockAcquired) {

            throw new Error(
                "Attendance synchronization is already running"
            );
        }

        // ========================================
        // 2. Validate company
        // ========================================

        const companyResult = await client.query(`
            SELECT id
            FROM ${DB_SCHEMA}.companies
            WHERE id = $1
        `, [companyId]);

        if (companyResult.rowCount === 0) {

            throw new Error(
                "Company not found"
            );
        }

        // ========================================
        // 3. Initialize synchronization state
        // ========================================

        await client.query(`
            INSERT INTO ${DB_SCHEMA}.attendance_sync_state
            (
                company_id,
                sync_status,
                records_synced
            )
            VALUES ($1, 'pending', 0)

            ON CONFLICT (company_id)
            DO NOTHING
        `, [companyId]);

        stateInitialized = true;

        // ========================================
        // 4. Read saved synchronization cursor
        // ========================================

        const stateResult = await client.query(`
            SELECT
                id,
                last_record,
                sync_status,
                records_synced
            FROM ${DB_SCHEMA}.attendance_sync_state
            WHERE company_id = $1
        `, [companyId]);

        const state = stateResult.rows[0];

        if (!state) {

            throw new Error(
                "Attendance sync state not found"
            );
        }

        const lastRecord = String(
            state.last_record ||
            initialLastRecord ||
            ""
        ).trim();

        if (!lastRecord) {

            throw new Error(
                "Initial LastRecord is required"
            );
        }

        if (!CURSOR_PATTERN.test(lastRecord)) {

            throw new Error(
                "Invalid LastRecord cursor"
            );
        }

        // ========================================
        // 5. Mark synchronization as processing
        // ========================================

        await client.query(`
            UPDATE ${DB_SCHEMA}.attendance_sync_state

            SET
                sync_status = 'processing',
                last_attempt_at = NOW(),
                error_message = NULL,
                updated_at = NOW()

            WHERE company_id = $1
        `, [companyId]);

        // ========================================
        // 6. Fetch new biometric punch records
        // ========================================

        const response = await fetchPunches({

            empcode: "ALL",

            lastRecord

        });

        // ========================================
        // 7. Validate vendor API response
        // ========================================

        if (
            !response ||
            response.Error !== false ||
            !Array.isArray(response.PunchData)
        ) {

            throw new Error(
                "Invalid attendance API response"
            );
        }

        const records = response.PunchData;

        // Handles MaxRecord = "0" when no
        // new biometric punches are available.

        const maxRecord = resolveMaxRecord(
            response,
            lastRecord
        );

        // ========================================
        // 8. Start database transaction
        // ========================================

        await client.query("BEGIN");

        transactionStarted = true;

        // ========================================
        // 9. Process biometric punch records
        // ========================================

        for (const record of records) {

            const {
                deviceCode,
                employeeName,
                sourceRecordId,
                sourceTable,
                punchedAt,
                machineId,
                punchFlag
            } = validatePunch(record);

            let employeeId =
                employeeCache.get(deviceCode);

            // ====================================
            // 10. Find or create employee
            // ====================================

            if (employeeId === undefined) {

                const existingEmployee =
                    await client.query(`
                        SELECT id
                        FROM ${DB_SCHEMA}.employees

                        WHERE company_id = $1
                        AND device_code = $2
                    `, [
                        companyId,
                        deviceCode
                    ]);

                if (existingEmployee.rowCount > 0) {

                    employeeId =
                        existingEmployee.rows[0].id;

                } else {

                    const insertedEmployee =
                        await client.query(`
                            INSERT INTO
                                ${DB_SCHEMA}.employees
                            (
                                company_id,
                                device_code,
                                name,
                                mapping_status,
                                is_active
                            )
                            VALUES (
                                $1,
                                $2,
                                $3,
                                'pending',
                                true
                            )

                            ON CONFLICT (
                                company_id,
                                device_code
                            )
                            DO NOTHING

                            RETURNING id
                        `, [
                            companyId,
                            deviceCode,
                            employeeName
                        ]);

                    if (insertedEmployee.rowCount > 0) {

                        employeeId =
                            insertedEmployee.rows[0].id;

                        employeesCreated++;

                    } else {

                        // Handle concurrent employee
                        // creation safely.

                        const employeeResult =
                            await client.query(`
                                SELECT id
                                FROM ${DB_SCHEMA}.employees

                                WHERE company_id = $1
                                AND device_code = $2
                            `, [
                                companyId,
                                deviceCode
                            ]);

                        if (
                            employeeResult.rowCount === 0
                        ) {

                            throw new Error(
                                "Unable to resolve employee"
                            );
                        }

                        employeeId =
                            employeeResult.rows[0].id;
                    }
                }

                employeeCache.set(
                    deviceCode,
                    employeeId
                );
            }

            // ====================================
            // 11. Insert raw biometric punch
            // ====================================

            const punchResult = await client.query(`
                INSERT INTO ${DB_SCHEMA}.punches
                (
                    company_id,
                    employee_id,
                    punched_at,
                    machine_id,
                    punch_flag,
                    source_record_id,
                    source_table,
                    raw_data
                )

                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    $8::jsonb
                )

                ON CONFLICT (
                    company_id,
                    source_table,
                    source_record_id
                )

                DO NOTHING

                RETURNING id
            `, [
                companyId,
                employeeId,
                punchedAt,
                machineId,
                punchFlag,
                sourceRecordId,
                sourceTable,
                JSON.stringify(record)
            ]);

            if (punchResult.rowCount > 0) {

                punchesInserted++;

            } else {

                duplicatePunches++;
            }
        }

        // ========================================
        // 12. Update synchronization state
        // ========================================

        await client.query(`
            UPDATE ${DB_SCHEMA}.attendance_sync_state

            SET
                last_record = $2,

                last_synced_at = NOW(),

                sync_status = 'success',

                records_synced =
                    records_synced + $3,

                error_message = NULL,

                updated_at = NOW()

            WHERE company_id = $1
        `, [
            companyId,
            maxRecord,
            punchesInserted
        ]);

        // ========================================
        // 13. Commit transaction
        // ========================================

        await client.query("COMMIT");

        transactionStarted = false;

        // ========================================
        // 14. Return synchronization response
        // ========================================

        return {

            success: true,

            message:
                "Attendance synchronized successfully",

            data: {

                company_id: companyId,

                records_received: records.length,

                employees_created: employeesCreated,

                punches_inserted: punchesInserted,

                duplicate_punches: duplicatePunches,

                previous_last_record: lastRecord,

                last_record: maxRecord
            }
        };

    } catch (error) {

        // ========================================
        // 15. Rollback failed transaction
        // ========================================

        if (transactionStarted) {

            try {

                await client.query("ROLLBACK");

                transactionStarted = false;

            } catch (rollbackError) {

                destroyClient = true;

                console.error(
                    "Attendance rollback failed:",
                    rollbackError.message
                );
            }
        }

        // ========================================
        // 16. Save synchronization failure
        // ========================================

        if (
            lockAcquired &&
            stateInitialized &&
            !destroyClient
        ) {

            try {

                await client.query(`
                    UPDATE
                        ${DB_SCHEMA}.attendance_sync_state

                    SET
                        sync_status = 'failed',

                        last_attempt_at = NOW(),

                        error_message = $2,

                        updated_at = NOW()

                    WHERE company_id = $1
                `, [
                    companyId,
                    String(
                        error.message ||
                        "Unknown synchronization error"
                    ).slice(0, 1000)
                ]);

            } catch (stateError) {

                console.error(
                    "Failed to update sync state:",
                    stateError.message
                );
            }
        }

        throw error;

    } finally {

        // ========================================
        // 17. Release synchronization lock
        // ========================================

        if (lockAcquired && !destroyClient) {

            try {

                const unlockResult =
                    await client.query(`
                        SELECT pg_advisory_unlock(
                            $1::integer,
                            $2::integer
                        ) AS unlocked
                    `, [
                        ATTENDANCE_LOCK_NAMESPACE,
                        companyId
                    ]);

                if (
                    unlockResult.rows[0].unlocked
                    !== true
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

        // Destroy unsafe connections instead of
        // returning them to the connection pool.

        client.release(destroyClient);
    }
}