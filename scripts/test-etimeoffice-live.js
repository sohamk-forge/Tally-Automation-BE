import dotenv from "dotenv";

import {
    downloadPunchData,
    downloadPunchDataMCID,
    downloadInOutPunchData
} from "../src/services/etimeoffice.service.js";

dotenv.config();

async function testAPI(name, fetchData, params, dataKey) {

    console.log(`\n========== ${name} ==========`);

    try {

        const response = await fetchData(params);

        const records = response[dataKey];

        if (
            response.Error !== false ||
            !Array.isArray(records)
        ) {
            throw new Error(
                "Unexpected API response structure"
            );
        }

        const uniqueEmployees = new Set(
            records
                .map(record => record.Empcode)
                .filter(code => code != null)
        );

        console.log(JSON.stringify({
            success: true,
            Error: response.Error,
            Msg: response.Msg,
            records_received: records.length,
            unique_employees: uniqueEmployees.size,
            response_fields: Object.keys(response),
            sample_fields: Object.keys(records[0] || {})
        }, null, 4));

    } catch (error) {

        console.error(
            `${name} failed:`,
            error.message
        );

        process.exitCode = 1;
    }
}

async function testAllAPIs() {

    const punchParams = {
        empcode: "ALL",
        fromDate: "14/12/2026_00:00",
        toDate: "14/12/2026_23:59"
    };

    const attendanceParams = {
        empcode: "ALL",
        fromDate: "14/12/2026",
        toDate: "14/12/2026"
    };

    await testAPI(
        "DownloadPunchData",
        downloadPunchData,
        punchParams,
        "PunchData"
    );

    await testAPI(
        "DownloadPunchDataMCID",
        downloadPunchDataMCID,
        punchParams,
        "PunchData"
    );

    await testAPI(
        "DownloadInOutPunchData",
        downloadInOutPunchData,
        attendanceParams,
        "InOutPunchData"
    );
}

testAllAPIs();