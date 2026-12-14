import dotenv from "dotenv";
import pg from "pg";

import {
    syncAttendance
} from "../src/services/attendanceSync.service.js";

dotenv.config();

const { Pool } = pg;

const databaseUrl =
    process.env.ATTENDANCE_IMPORT_DATABASE_URL;

const initialLastRecord =
    process.env.ETIMEOFFICE_INITIAL_LAST_RECORD;

if (!databaseUrl) {
    throw new Error("Database URL is missing");
}

if (!initialLastRecord) {
    throw new Error("Initial LastRecord is missing");
}

const pool = new Pool({
    connectionString: databaseUrl
});

async function testLiveAttendanceSync() {

    try {

        // Verify destination database

        const databaseResult = await pool.query(`
            SELECT current_database() AS database
        `);

        const database =
            databaseResult.rows[0].database;

        if (database !== "tally_dashboard") {
            throw new Error(
                "Incorrect destination database"
            );
        }

        const companyId = 4;

        // Verify company

        const companyResult = await pool.query(`
            SELECT id, name
            FROM app_test.companies
            WHERE id = $1
        `, [companyId]);

        if (companyResult.rowCount === 0) {
            throw new Error("Company not found");
        }

        // Verify synchronization state

        const stateResult = await pool.query(`
            SELECT
                last_record,
                sync_status,
                records_synced
            FROM app_test.attendance_sync_state
            WHERE company_id = $1
        `, [companyId]);

        if (stateResult.rowCount === 0) {
            throw new Error(
                "Attendance sync state not initialized"
            );
        }

        const state = stateResult.rows[0];

        console.log("Database:", database);

        console.log("Company ID:", companyId);

        console.log(
            "Company:",
            companyResult.rows[0].name
        );

        console.log(
            "Starting cursor:",
            state.last_record || initialLastRecord
        );

        console.log(
            "Starting live biometric punch synchronization..."
        );

        const result = await syncAttendance({

            pool,

            companyId,

            initialLastRecord

        });

        console.log(
            JSON.stringify(result, null, 4)
        );

        if (!result.success) {
            process.exitCode = 1;
        }

    } catch (error) {

        console.error(
            "Live attendance sync failed:",
            error.message
        );

        process.exitCode = 1;

    } finally {

        await pool.end();
    }
}

testLiveAttendanceSync();