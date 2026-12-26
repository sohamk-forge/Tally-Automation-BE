const DB_SCHEMA = "app_test";

export async function up(knex) {

    // 1. Enable company and branch scoped job card reference
    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("job_cards", (table) => {

            table.unique(
                ["company_id", "branch_id", "id"],
                "job_cards_company_branch_id_uq"
            );
        });

    // 2. Create branch-wise gate pass number sequence
    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("service_gate_pass_sequences", (table) => {

            table.integer("company_id")
                .notNullable();

            table.integer("branch_id")
                .notNullable();

            table.integer("last_number")
                .notNullable()
                .defaultTo(0);

            table.primary(
                ["company_id", "branch_id"]
            );

            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.branches`);

            table.check(
                "last_number >= 0",
                [],
                "service_gate_pass_sequence_check"
            );
        });

    // 3. Create service gate passes table
    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("service_gate_passes", (table) => {

            table.increments("id");

            table.integer("company_id")
                .notNullable();

            table.integer("branch_id")
                .notNullable();

            table.integer("job_id")
                .notNullable();

            table.text("gate_pass_no")
                .notNullable();

            // Ensure the job belongs to this company and branch
            table.foreign([
                "company_id",
                "branch_id",
                "job_id"
            ])
                .references([
                    "company_id",
                    "branch_id",
                    "id"
                ])
                .inTable(`${DB_SCHEMA}.job_cards`);

            // Payment confirmation event
            table.integer("payment_event_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.job_events`);

            // Advisor handover event
            table.integer("handover_event_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.job_events`);

            // Printed gate pass details at issuance time
            table.jsonb("snapshot")
                .notNullable();

            table.integer("issued_by")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamp("issued_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            // One gate pass per service job
            table.unique(
                ["company_id", "job_id"],
                "service_gate_passes_job_uq"
            );

            // Unique gate pass number within a branch
            table.unique(
                [
                    "company_id",
                    "branch_id",
                    "gate_pass_no"
                ],
                "service_gate_passes_number_uq"
            );
        });
}

export async function down(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("service_gate_passes");

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("service_gate_pass_sequences");

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("job_cards", (table) => {

            table.dropUnique(
                ["company_id", "branch_id", "id"],
                "job_cards_company_branch_id_uq"
            );
        });
}