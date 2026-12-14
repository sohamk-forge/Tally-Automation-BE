import dotenv from "dotenv";
import pg from "pg";

import {
    syncAttendance
} from "../src/services/attendanceSync.service.js";

dotenv.config();

const { Pool } = pg;

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) {
    throw new Error("Test database URL is required");
}

const pool = new Pool({
    connectionString:
        process.env.ATTENDANCE_TEST_DATABASE_URL
});


// Mock E-TimeOffice API response
async function mockFetchPunches(params) {

    console.log("Request parameters:", params);

    if (params.lastRecord !== "122026$105") {
        throw new Error("Unexpected synchronization cursor");
    }

    return {
        Error: false,
        Msg: "Success",

        PunchData: [
            {
                Name: "Rollback Test Employee",
                Empcode: "TEST0004",
                PunchDate: "12/12/2026 15:00:00",
                M_Flag: null,
                ID: 106,
                Table: "MockTextFileData122026"
            },
            {
                Name: "Invalid Test Employee",
                Empcode: "TEST0005",
                PunchDate: "INVALID_DATE",
                M_Flag: null,
                ID: 107,
                Table: "MockTextFileData122026"
            }
        ],

        MaxRecord: "122026$107"
    };
}

async function testSync() {

    try {

        const result = await syncAttendance({
            pool,
            companyId: 4,
            initialLastRecord: "122026$100",
            fetchPunches: mockFetchPunches
        });

        console.log(
            JSON.stringify(result, null, 4)
        );

    } catch (error) {

        console.error(
            "Synchronization failed:",
            error.message
        );

        process.exitCode = 1;

    } finally {

        await pool.end();

    }
}

testSync();