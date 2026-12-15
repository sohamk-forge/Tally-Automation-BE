const DB_SCHEMA = "app_test";

const DEFAULT_FRESHNESS_MS = 300000;

export async function getAttendanceFreshness({
    pool,
    companyId
}) {

    companyId = Number(companyId);

    if (
        !Number.isInteger(companyId) ||
        companyId <= 0 ||
        companyId > 2147483647
    ) {
        throw new Error("Invalid company ID");
    }

    const freshnessMs = Number(
        process.env.ETIMEOFFICE_ATTENDANCE_FRESHNESS_MS
        ?? DEFAULT_FRESHNESS_MS
    );

    if (
        !Number.isSafeInteger(freshnessMs) ||
        freshnessMs <= 0
    ) {
        throw new Error(
            "Invalid attendance freshness configuration"
        );
    }

    const result = await pool.query(`
        SELECT
            company_id,
            daily_attendance_date::text,
            daily_last_synced_at,
            daily_last_attempt_at,
            daily_sync_status,
            daily_records_synced,
            daily_error_message,

            (
                (NOW() AT TIME ZONE 'Asia/Kolkata')::date
            )::text AS current_attendance_date,

            EXTRACT(
                EPOCH FROM (
                    NOW() - daily_last_synced_at
                )
            ) * 1000 AS age_ms

        FROM ${DB_SCHEMA}.attendance_sync_state

        WHERE company_id = $1
    `, [companyId]);

    if (result.rows.length === 0) {

        return {
            company_id: companyId,
            is_fresh: false,
            freshness_status: "unavailable",
            reason: "Attendance synchronization not initialized"
        };
    }

    const state = result.rows[0];

    const ageMs = state.age_ms === null
        ? null
        : Number(state.age_ms);

    let isFresh = false;
    let freshnessStatus = "unavailable";
    let reason = null;

    if (state.daily_sync_status !== "success") {

        reason = `Daily synchronization status: ${
            state.daily_sync_status
        }`;

    } else if (!state.daily_last_synced_at) {

        reason = "Attendance has never been synchronized";

    } else if (
        state.daily_attendance_date !==
        state.current_attendance_date
    ) {

        freshnessStatus = "stale";
        reason = "Attendance date is not today";

    } else if (state.daily_records_synced <= 0) {

        reason = "No attendance records synchronized";

    } else if (
        ageMs === null ||
        !Number.isFinite(ageMs) ||
        ageMs < 0
    ) {

        reason = "Invalid synchronization timestamp";

    } else if (ageMs > freshnessMs) {

        freshnessStatus = "stale";
        reason = "Attendance synchronization is outdated";

    } else {

        isFresh = true;
        freshnessStatus = "fresh";
        reason = "Attendance synchronization is up to date";
    }

    return {
        company_id: companyId,
        attendance_date: state.daily_attendance_date,
        current_date: state.current_attendance_date,

        is_fresh: isFresh,
        freshness_status: freshnessStatus,
        reason,

        sync_status: state.daily_sync_status,
        last_synced_at: state.daily_last_synced_at,
        last_attempt_at: state.daily_last_attempt_at,

        records_synced: state.daily_records_synced,

        minutes_since_last_sync:
            ageMs === null
                ? null
                : Number((ageMs / 60000).toFixed(2)),

        freshness_threshold_minutes:
            freshnessMs / 60000,

        error_message: state.daily_error_message
    };
}