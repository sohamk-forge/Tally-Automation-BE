import dotenv from "dotenv";
import pg from "pg";

import {
    importEmployees
} from "../src/services/employeeImport.service.js";

dotenv.config();

const { Pool } = pg;

const pool = new Pool({

    connectionString:
        process.env.ATTENDANCE_IMPORT_DATABASE_URL

});

async function testEmployeeImport() {

    try {

        if (!process.env.ATTENDANCE_IMPORT_DATABASE_URL) {
            throw new Error(
                "Database URL is missing"
            );
        }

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

        console.log("Database:", database);

       console.log("Starting actual employee import...");

        const result = await importEmployees({

            pool,

            companyId: 4,

            date: "14/12/2026",

            dryRun: false

        });

        console.log(
            JSON.stringify(result, null, 4)
        );

    } catch (error) {

        console.error(
            "Employee import failed:",
            error.message
        );

        process.exitCode = 1;

    } finally {

        await pool.end();
    }
}

testEmployeeImport();