import dotenv from "dotenv";

import {
    downloadInOutPunchData
} from "../src/services/etimeoffice.service.js";

dotenv.config();

function countValues(values) {

    const counts = {};

    for (const value of values) {

        const key = String(value ?? "NULL");

        counts[key] = (counts[key] || 0) + 1;
    }

    return counts;
}

function isValidTime(value) {

    return (
        typeof value === "string" &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
    );
}

function isMissingTime(value) {

    return (
        value == null ||
        value === "" ||
        value === "--:--"
    );
}

async function analyzeAttendance() {

    try {

        const response = await downloadInOutPunchData({
            empcode: "ALL",
            fromDate: "14/12/2026",
            toDate: "14/12/2026"
        });

        if (
            response.Error !== false ||
            !Array.isArray(response.InOutPunchData)
        ) {
            throw new Error("Invalid attendance response");
        }

        const records = response.InOutPunchData;
        
        const statusBreakdown = {};

for (const record of records) {

    const status = String(
        record.Status ?? "UNKNOWN"
    );

    if (!statusBreakdown[status]) {

        statusBreakdown[status] = {
            total: 0,
            only_in: 0,
            both_in_out: 0,
            no_punch: 0,
            only_out: 0,
            invalid_time: 0
        };
    }

    const summary = statusBreakdown[status];

    summary.total++;

    const inValid = isValidTime(record.INTime);
    const outValid = isValidTime(record.OUTTime);

    const inMissing = isMissingTime(record.INTime);
    const outMissing = isMissingTime(record.OUTTime);

    if (inValid && outMissing) {

        summary.only_in++;

    } else if (inValid && outValid) {

        summary.both_in_out++;

    } else if (inMissing && outMissing) {

        summary.no_punch++;

    } else if (inMissing && outValid) {

        summary.only_out++;

    } else {

        summary.invalid_time++;
    }
}

console.log(
    "Vendor status breakdown:",
    JSON.stringify(statusBreakdown, null, 4)
);

        let onlyIn = 0;
        let bothInOut = 0;
        let noPunch = 0;
        let onlyOut = 0;
        let invalidTime = 0;
        let outBeforeIn = 0;

        const invalidTimeValues = new Set();

        for (const record of records) {

            const inValid = isValidTime(record.INTime);
            const outValid = isValidTime(record.OUTTime);

            const inMissing = isMissingTime(record.INTime);
            const outMissing = isMissingTime(record.OUTTime);

            if (
                (!inValid && !inMissing) ||
                (!outValid && !outMissing)
            ) {

                invalidTime++;

                if (!inValid && !inMissing) {
                    invalidTimeValues.add(record.INTime);
                }

                if (!outValid && !outMissing) {
                    invalidTimeValues.add(record.OUTTime);
                }

                continue;
            }

            if (inValid && outMissing) {

                onlyIn++;

            } else if (inValid && outValid) {

                bothInOut++;

                if (record.OUTTime < record.INTime) {
                    outBeforeIn++;
                }

            } else if (inMissing && outMissing) {

                noPunch++;

            } else if (inMissing && outValid) {

                onlyOut++;
            }
        }

        console.log(JSON.stringify({

            total_records: records.length,

            unique_employees: new Set(
                records.map(record => record.Empcode)
            ).size,

            vendor_status_counts: countValues(
                records.map(record => record.Status)
            ),

            attendance_dates: countValues(
                records.map(record => record.DateString)
            ),

            attendance_analysis: {
                only_in: onlyIn,
                both_in_out: bothInOut,
                no_punch: noPunch,
                only_out: onlyOut,
                invalid_time: invalidTime,
                out_before_in: outBeforeIn
            },

            invalid_time_values: [
                ...invalidTimeValues
            ],

            missing_employee_codes: records.filter(
                record => !String(
                    record.Empcode ?? ""
                ).trim()
            ).length,

            missing_employee_names: records.filter(
                record => !String(
                    record.Name ?? ""
                ).trim()
            ).length

        }, null, 4));

    } catch (error) {

        console.error(
            "Attendance analysis failed:",
            error.message
        );

        process.exitCode = 1;
    }
}

analyzeAttendance();