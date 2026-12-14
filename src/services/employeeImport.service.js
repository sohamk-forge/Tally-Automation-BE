import {
    downloadInOutPunchData
} from "./etimeoffice.service.js";

export async function importEmployees({
    pool,
    companyId,
    date,
    dryRun = true,
    fetchAttendance = downloadInOutPunchData
}) {

    if (!Number.isInteger(companyId) || companyId <= 0) {
        throw new Error("Invalid company ID");
    }

    if (
        typeof date !== "string" ||
        !/^\d{2}\/\d{2}\/\d{4}$/.test(date)
    ) {
        throw new Error("Date must be in DD/MM/YYYY format");
    }

    if (typeof dryRun !== "boolean") {
        throw new Error("Invalid dryRun value");
    }

    const client = await pool.connect();

    let transactionStarted = false;

    try {

        // 1. Validate company

        const companyResult = await client.query(`
            SELECT id, name
            FROM app_test.companies
            WHERE id = $1
        `, [companyId]);

        if (companyResult.rowCount === 0) {
            throw new Error("Company not found");
        }

        // 2. Fetch E-TimeOffice data

        const response = await fetchAttendance({
            empcode: "ALL",
            fromDate: date,
            toDate: date
        });

        if (
            response.Error !== false ||
            !Array.isArray(response.InOutPunchData)
        ) {
            throw new Error(
                "Invalid E-TimeOffice response"
            );
        }

        const records = response.InOutPunchData;

        // 3. Validate and deduplicate employees

        const employees = new Map();

        for (const record of records) {

            const deviceCode =
                typeof record.Empcode === "string"
                    ? record.Empcode.trim()
                    : "";

            const name =
                typeof record.Name === "string"
                    ? record.Name.trim()
                    : "";

            if (!deviceCode || !name) {
                throw new Error(
                    "Employee code or name is missing"
                );
            }

            if (record.DateString !== date) {
                throw new Error(
                    "Unexpected attendance date"
                );
            }

            if (
                employees.has(deviceCode) &&
                employees.get(deviceCode) !== name
            ) {
                throw new Error(
                    "Conflicting employee names for device code"
                );
            }

            employees.set(deviceCode, name);
        }

        let employeesCreated = 0;
        let existingEmployees = 0;
        let employeesToCreate = 0;

        // 4. Start transaction for actual import

        if (!dryRun) {

            await client.query("BEGIN");

            transactionStarted = true;

            await client.query(`
                SELECT pg_advisory_xact_lock(
                    8241,
                    $1::integer
                )
            `, [companyId]);
        }

        // 5. Import employees

        for (const [deviceCode, name] of employees) {

            if (dryRun) {

                const existing = await client.query(`
                    SELECT id
                    FROM app_test.employees
                    WHERE company_id = $1
                    AND device_code = $2
                `, [companyId, deviceCode]);

                if (existing.rowCount > 0) {
                    existingEmployees++;
                } else {
                    employeesToCreate++;
                }

                continue;
            }

            const result = await client.query(`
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
                )
                DO NOTHING

                RETURNING id
            `, [
                companyId,
                deviceCode,
                name
            ]);

            if (result.rowCount > 0) {
                employeesCreated++;
            } else {
                existingEmployees++;
            }
        }

        // 6. Commit transaction

        if (transactionStarted) {

            await client.query("COMMIT");

            transactionStarted = false;
        }

        // 7. Return import summary

        return {
            success: true,

            message: dryRun
                ? "Employee import preview completed"
                : "Employee import completed successfully",

            data: {
                company_id: companyId,
                company_name: companyResult.rows[0].name,
                dry_run: dryRun,
                records_received: records.length,
                unique_employees: employees.size,
                duplicate_source_records:
                    records.length - employees.size,
                employees_to_create: employeesToCreate,
                employees_created: employeesCreated,
                existing_employees: existingEmployees
            }
        };

    } catch (error) {

        if (transactionStarted) {
            await client.query("ROLLBACK");
        }

        throw error;

    } finally {

        client.release();
    }
}