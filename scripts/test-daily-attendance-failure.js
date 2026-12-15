import dotenv from "dotenv";
import pg from "pg";

import {
    syncDailyAttendance
} from "../src/services/dailyAttendance.service.js";

dotenv.config();

const { Pool } = pg;

if (!process.env.ATTENDANCE_IMPORT_DATABASE_URL) {
    throw new Error(
        "ATTENDANCE_IMPORT_DATABASE_URL is required"
    );
}

const pool = new Pool({
    connectionString:
        process.env.ATTENDANCE_IMPORT_DATABASE_URL
});

async function mockFailedAttendance() {
    throw new Error("Simulated attendance API failure");
}

async function main() {

    try {

        const db = await pool.query(
            "SELECT current_database() AS database"
        );

        if (
            db.rows[0].database !== "tally_dashboard"
        ) {
            throw new Error("Unexpected database");
        }

        console.log(
            "Starting daily attendance failure test..."
        );

        try {

            await syncDailyAttendance({
                pool,
                companyId: 4,
                date: "15/12/2026",
                fetchAttendance: mockFailedAttendance
            });

            throw new Error(
                "Test failed: synchronization unexpectedly succeeded"
            );

        } catch (error) {

            if (
                error.message !==
                "Simulated attendance API failure"
            ) {
                throw error;
            }

            console.log(
                "Expected failure received:",
                error.message
            );
        }

    } catch (error) {

        console.error(error.message);
        process.exitCode = 1;

    } finally {

        await pool.end();
    }
}

main();