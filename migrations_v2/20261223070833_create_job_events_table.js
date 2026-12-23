const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("job_events", (table) => {

            // Primary key
            table.increments("id");

            // Company
            table.integer("company_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.companies`);

            // Service job card
            table.integer("job_id")
                .notNullable();

            table.foreign(["company_id", "job_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.job_cards`);

            // Event performed
            table.text("event_type")
                .notNullable();

            // Previous job status
            table.text("from_status")
                .nullable();

            // New job status
            table.text("to_status")
                .notNullable();

            // User who performed the action
            table.integer("user_id")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            // Employee associated with the event
            table.integer("employee_id")
                .nullable();

            table.foreign(["company_id", "employee_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.employees`);

            // Additional event details
            table.jsonb("metadata")
                .nullable();

            // Event timestamp
            table.timestamp("at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            // Valid previous status
            table.check(
                `from_status IS NULL OR from_status IN (
                    'WAITING_ADVISOR',
                    'INSPECTION',
                    'ON_BAY',
                    'READY_FOR_DELIVERY',
                    'COMPLETED'
                )`,
                [],
                "job_events_from_status_check"
            );

            // Valid new status
            table.check(
                `to_status IN (
                    'WAITING_ADVISOR',
                    'INSPECTION',
                    'ON_BAY',
                    'READY_FOR_DELIVERY',
                    'COMPLETED'
                )`,
                [],
                "job_events_to_status_check"
            );

            table.check(
                "trim(event_type) <> ''",
                [],
                "job_events_type_check"
            );

            // Job history lookup
            table.index(
                ["company_id", "job_id", "at"],
                "job_events_history_idx"
            );

            // Daily report lookup
            table.index(
                ["company_id", "event_type", "at"],
                "job_events_report_idx"
            );
        });
}

export async function down(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("job_events");

}