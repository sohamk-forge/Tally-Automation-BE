import dotenv from "dotenv";
import pg from "pg";

import {
    removeAttendanceOverride
} from "../src/services/attendanceOverride.service.js";

dotenv.config();

const { Pool } = pg;

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) {
    throw new Error("Test database URL is required");
}

const databaseUrl = new URL(
    process.env.ATTENDANCE_TEST_DATABASE_URL
);

if (databaseUrl.pathname !== "/attendance_test") {
    throw new Error(
        "Testing is allowed only on attendance_test database"
    );
}

const pool = new Pool({
    connectionString:
        process.env.ATTENDANCE_TEST_DATABASE_URL
});

async function testRemoveOverride() {

    try {

        const result = await removeAttendanceOverride({
            pool,
            companyId: 4,
            employeeId: 8,
            attendanceDate: "2026-12-12",
            reason: "Biometric attendance feed restored",
            performedBy: 1
        });

        console.log(
            JSON.stringify(result, null, 4)
        );

    } catch (error) {

        console.error(
            "Override removal failed:",
            error.message
        );

        process.exitCode = 1;

    } finally {

        await pool.end();
    }
}

testRemoveOverride();