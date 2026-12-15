const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("attendance_sync_state", (table) => {

            // Date of the last successful daily attendance sync
            table.date("daily_attendance_date")
                .nullable();

            // Last successful synchronization timestamp
            table.timestamp("daily_last_synced_at", {
                useTz: true
            })
                .nullable();

            // Last synchronization attempt timestamp
            table.timestamp("daily_last_attempt_at", {
                useTz: true
            })
                .nullable();

            // Daily synchronization status
            table.text("daily_sync_status")
                .notNullable()
                .defaultTo("pending");

            // Number of records processed in the last successful sync
            table.integer("daily_records_synced")
                .notNullable()
                .defaultTo(0);

            // Daily synchronization error
            table.text("daily_error_message")
                .nullable();

            // Validate synchronization status
            table.check(
                "daily_sync_status IN ('pending', 'processing', 'success', 'failed')",
                [],
                "attendance_daily_sync_status_check"
            );

            // Prevent negative record counts
            table.check(
                "daily_records_synced >= 0",
                [],
                "attendance_daily_sync_records_check"
            );
        });
}

export async function down(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("attendance_sync_state", (table) => {

            table.dropChecks(
                "attendance_daily_sync_status_check"
            );

            table.dropChecks(
                "attendance_daily_sync_records_check"
            );

            table.dropColumn("daily_attendance_date");

            table.dropColumn("daily_last_synced_at");

            table.dropColumn("daily_last_attempt_at");

            table.dropColumn("daily_sync_status");

            table.dropColumn("daily_records_synced");

            table.dropColumn("daily_error_message");
        });
}