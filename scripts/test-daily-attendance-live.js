import dotenv from "dotenv";
import pg from "pg";

import {
    syncDailyAttendance
} from "../src/services/dailyAttendance.service.js";

dotenv.config();

const { Pool } = pg;

const databaseUrl =
    process.env.ATTENDANCE_IMPORT_DATABASE_URL;

if (!databaseUrl) {
    throw new Error("Database URL is missing");
}

const pool = new Pool({
    connectionString: databaseUrl
});

async function testLiveDailyAttendance() {

    try {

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

        const employeeResult = await pool.query(`
            SELECT COUNT(*)::integer AS total
            FROM app_test.employees
            WHERE company_id = $1
        `, [4]);

        const totalEmployees =
            employeeResult.rows[0].total;

        if (totalEmployees === 0) {

            throw new Error(
                "No imported employees found"
            );
        }

        console.log("Database:", database);

        console.log("Company ID:", 4);

        console.log(
            "Imported employees:",
            totalEmployees
        );

        console.log(
            "Starting live daily attendance synchronization..."
        );

        const result = await syncDailyAttendance({

            pool,

            companyId: 4,

            date: "14/12/2026"

        });

        console.log(
            JSON.stringify(result, null, 4)
        );

        if (!result.success) {
            process.exitCode = 1;
        }

    } catch (error) {

        console.error(
            "Daily attendance sync failed:",
            error.message
        );

        process.exitCode = 1;

    } finally {

        await pool.end();
    }
}

testLiveDailyAttendance();