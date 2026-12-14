import dotenv from "dotenv";

import {
    downloadLastPunchData
} from "../src/services/etimeoffice.service.js";

dotenv.config();

async function testLastPunchData() {

    try {

        const lastRecord =
            process.env.ETIMEOFFICE_INITIAL_LAST_RECORD;

        if (!lastRecord) {
            throw new Error(
                "Initial LastRecord is required"
            );
        }

        console.log(
            "Testing DownloadLastPunchData API..."
        );

        const response = await downloadLastPunchData({

            

            empcode: "ALL",

            lastRecord

        });

        console.log("Cursor debugging:", JSON.stringify({
    Error: response.Error,
    Msg: response.Msg,

    requested_cursor: lastRecord,

    returned_max_record:
        response.MaxRecord ?? null,

    max_record_type:
        typeof response.MaxRecord,

    table_name:
        response.TableName ?? null,

    punch_data_type:
        typeof response.PunchData,

    records_received:
        Array.isArray(response.PunchData)
            ? response.PunchData.length
            : null

}, null, 4));

        if (
            response.Error !== false ||
            !Array.isArray(response.PunchData)
        ) {
            throw new Error(
                "Invalid API response"
            );
        }

        const records = response.PunchData;
  

        const sourceKeys = new Set();
const punchDates = [];
const flagCounts = {};
const sourceTables = new Set();

let duplicateSourceRecords = 0;
let invalidPunchDates = 0;
let missingEmployeeCodes = 0;
let missingEmployeeNames = 0;

for (const record of records) {

    const sourceKey = JSON.stringify([
        record.Table,
        record.ID
    ]);

    if (sourceKeys.has(sourceKey)) {
        duplicateSourceRecords++;
    }

    sourceKeys.add(sourceKey);

    sourceTables.add(record.Table);

    if (
        typeof record.Empcode !== "string" ||
        !record.Empcode.trim()
    ) {
        missingEmployeeCodes++;
    }

    if (
        typeof record.Name !== "string" ||
        !record.Name.trim()
    ) {
        missingEmployeeNames++;
    }

    const match = String(
        record.PunchDate ?? ""
    ).match(
        /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/
    );

    if (!match) {

        invalidPunchDates++;

    } else {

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

        const parsed = new Date(`${formatted}Z`);

        if (
            Number.isNaN(parsed.getTime()) ||
            parsed.toISOString().slice(0, 19) !== formatted
        ) {

            invalidPunchDates++;

        } else {

            punchDates.push(formatted);
        }
    }

    const flag = String(
        record.M_Flag ?? "NULL"
    );

    flagCounts[flag] =
        (flagCounts[flag] || 0) + 1;
}

punchDates.sort();

console.log(
    "Raw punch validation:",
    JSON.stringify({

        total_records: records.length,

        unique_source_records: sourceKeys.size,

        duplicate_source_records:
            duplicateSourceRecords,

        invalid_punch_dates:
            invalidPunchDates,

        missing_employee_codes:
            missingEmployeeCodes,

        missing_employee_names:
            missingEmployeeNames,

        earliest_punch_date:
            punchDates[0] ?? null,

        latest_punch_date:
            punchDates.at(-1) ?? null,

        punch_flag_counts:
            flagCounts,

        source_tables:
            [...sourceTables],

        field_types: {
            Empcode: typeof records[0]?.Empcode,
            ID: typeof records[0]?.ID,
            PunchDate: typeof records[0]?.PunchDate,
            Table: typeof records[0]?.Table
        }

    }, null, 4)
);

        console.log(JSON.stringify({

            success: true,

            Error: response.Error,

            Msg: response.Msg,

            records_received: records.length,

            unique_employees: new Set(
                records.map(record => record.Empcode)
            ).size,

            previous_last_record: lastRecord,

            max_record: response.MaxRecord,

            table_name: response.TableName,

            response_fields: Object.keys(response),

            sample_fields: Object.keys(
                records[0] || {}
            ),

            missing_source_ids: records.filter(
                record =>
                    record.ID == null ||
                    !String(record.ID).trim()
            ).length,

            missing_source_tables: records.filter(
                record =>
                    !String(record.Table ?? "").trim()
            ).length,

            missing_punch_dates: records.filter(
                record => !record.PunchDate
            ).length

        }, null, 4));

    } catch (error) {

        console.error(
            "Last punch API test failed:",
            error.message
        );

        process.exitCode = 1;
    }
}

testLastPunchData();