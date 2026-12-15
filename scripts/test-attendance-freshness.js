import dotenv from "dotenv";
import pg from "pg";

import {
    getAttendanceFreshness
} from "../src/services/attendanceFreshness.service.js";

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

        console.log("Checking attendance freshness...");

        const result = await getAttendanceFreshness({
            pool,
            companyId: 4
        });

        console.log(
            JSON.stringify(result, null, 4)
        );

    } catch (error) {

        console.error(error.message);
        process.exitCode = 1;

    } finally {

        await pool.end();
    }
}

main();