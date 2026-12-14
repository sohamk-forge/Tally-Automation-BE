import {
    downloadLastPunchData
} from "./etimeoffice.service.js";


// Convert E-TimeOffice punch date into timestamp
function parsePunchDate(value) {

    const match = String(value ?? "").match(
        /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/
    );

    if (!match) {
        throw new Error(`Invalid punch date: ${value}`);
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

    const validationDate = new Date(`${formatted}Z`);

    if (
        Number.isNaN(validationDate.getTime()) ||
        validationDate.toISOString().slice(0, 19) !== formatted
    ) {
        throw new Error(`Invalid punch date: ${value}`);
    }

    // Convert Indian local time to UTC
    const punchedAt = new Date(
        `${formatted}+05:30`
    );

    return punchedAt.toISOString();
}

// Main synchronization function
export async function syncAttendance({
    pool,
    companyId,
    initialLastRecord,
    fetchPunches = downloadLastPunchData
}) {
    if (!Number.isInteger(companyId) || companyId <= 0) {
        throw new Error("Invalid company ID");
    }

    const client = await pool.connect();

    let lockAcquired = false;

    try {
        // Prevent simultaneous sync for same company
        const lockResult = await client.query(
            `SELECT pg_try_advisory_lock(
                8241, $1::integer
            ) AS locked`,
            [companyId]
        );

        lockAcquired = lockResult.rows[0].locked;

        if (!lockAcquired) {
            return {
                success: false,
                message: "Synchronization already running"
            };
        }


        // Initialize sync state if not available
        await client.query(`
            INSERT INTO app_test.attendance_sync_state
                (company_id)
            VALUES ($1)
            ON CONFLICT (company_id) DO NOTHING
        `, [companyId]);


        // Read previous synchronization cursor
        const stateResult = await client.query(`
            SELECT last_record
            FROM app_test.attendance_sync_state
            WHERE company_id = $1
        `, [companyId]);

        const lastRecord =
            stateResult.rows[0].last_record ||
            initialLastRecord;

        if (!lastRecord) {
            throw new Error(
                "Initial E-TimeOffice cursor is required"
            );
        }


        // Mark synchronization as processing
        await client.query(`
            UPDATE app_test.attendance_sync_state
            SET sync_status = 'processing',
                last_attempt_at = NOW(),
                error_message = NULL,
                updated_at = NOW()
            WHERE company_id = $1
        `, [companyId]);


        // Pull records from E-TimeOffice
        const response = await fetchPunches({
            empcode: "ALL",
            lastRecord
        });

        if (
            response?.Error !== false ||
            !Array.isArray(response.PunchData)
        ) {
            throw new Error(
                "Invalid E-TimeOffice response"
            );
        }

        const punches = response.PunchData;

        const maxRecord =
            response.MaxRecord ||
            (punches.length === 0 ? lastRecord : null);

        if (
            typeof maxRecord !== "string" ||
            !/^(0[1-9]|1[0-2])\d{4}\$\d+$/.test(maxRecord)
        ) {
            throw new Error("Invalid MaxRecord cursor");
        }

        let employeesCreated = 0;
        let punchesInserted = 0;
        let duplicatePunches = 0;


        // Start database transaction
        await client.query("BEGIN");

        for (const punch of punches) {

            // Validate employee details
            const deviceCode =
                typeof punch.Empcode === "string"
                    ? punch.Empcode.trim()
                    : "";

            const name = String(
                punch.Name || ""
            ).trim();

            if (!deviceCode || !name) {
                throw new Error(
                    "Employee code or name is missing"
                );
            }

            if (
                punch.ID == null ||
                !String(punch.ID).trim() ||
                !String(punch.Table || "").trim()
            ) {
                throw new Error(
                    "Punch source ID or table is missing"
                );
            }

            const punchedAt = parsePunchDate(
                punch.PunchDate
            );


            // Automatically import employee
            const employeeResult = await client.query(`
                INSERT INTO app_test.employees (
                    company_id,
                    device_code,
                    name,
                    mapping_status
                )
                VALUES ($1, $2, $3, 'pending')
                ON CONFLICT (
                    company_id,
                    device_code
                ) DO NOTHING
                RETURNING id
            `, [
                companyId,
                deviceCode,
                name
            ]);

            let employeeId;

            if (employeeResult.rowCount > 0) {
                employeeId = employeeResult.rows[0].id;
                employeesCreated++;

            } else {

                // Find existing employee
                const existingEmployee =
                    await client.query(`
                        SELECT id
                        FROM app_test.employees
                        WHERE company_id = $1
                          AND device_code = $2
                    `, [
                        companyId,
                        deviceCode
                    ]);

                employeeId =
                    existingEmployee.rows[0].id;
            }


            // Insert punch without duplicates
            const punchResult = await client.query(`
                INSERT INTO app_test.punches (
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
                    $1, $2, $3, $4,
                    $5, $6, $7, $8::jsonb
                )
                ON CONFLICT (
                    company_id,
                    source_table,
                    source_record_id
                ) DO NOTHING
                RETURNING id
            `, [
                companyId,
                employeeId,
                punchedAt,
                punch.mcid == null
                    ? null : String(punch.mcid),
                punch.M_Flag == null
                    ? null : String(punch.M_Flag),
                String(punch.ID),
                String(punch.Table),
                JSON.stringify(punch)
            ]);

            if (punchResult.rowCount > 0) {
                punchesInserted++;
            } else {
                duplicatePunches++;
            }
        }


        // Update cursor after successful insertion
        await client.query(`
            UPDATE app_test.attendance_sync_state
            SET last_record = $2,
                last_synced_at = NOW(),
                sync_status = 'success',
                records_synced = records_synced + $3,
                error_message = NULL,
                updated_at = NOW()
            WHERE company_id = $1
        `, [
            companyId,
            maxRecord,
            punchesInserted
        ]);


        // Save all database changes
        await client.query("COMMIT");

        return {
            success: true,
            message: "Attendance synchronized successfully",
            data: {
                company_id: companyId,
                records_received: punches.length,
                employees_created: employeesCreated,
                punches_inserted: punchesInserted,
                duplicate_punches: duplicatePunches,
                previous_last_record: lastRecord,
                last_record: maxRecord
            }
        };

    } catch (error) {

        await client.query("ROLLBACK");

        if (lockAcquired) {
            await client.query(`
                UPDATE app_test.attendance_sync_state
                SET sync_status = 'failed',
                    error_message = $2,
                    last_attempt_at = NOW(),
                    updated_at = NOW()
                WHERE company_id = $1
            `, [
                companyId,
                error.message
            ]);
        }

        throw error;

    } finally {

        try {
            if (lockAcquired) {
                await client.query(
                    `SELECT pg_advisory_unlock(
                        8241, $1::integer
                    )`,
                    [companyId]
                );
            }
        } finally {
            client.release();
        }
    }
}