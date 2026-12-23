const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("job_cards", (table) => {

            // Primary key
            table.increments("id");

            // Company
            table.integer("company_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.companies`);

            // Branch
            table.integer("branch_id")
                .notNullable();

            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.branches`);

            // Vehicle registration number
            table.text("plate")
                .notNullable();

            // Service type selected during inspection
            table.text("job_type")
                .nullable();

            // Current job status
            table.text("status")
                .notNullable()
                .defaultTo("WAITING_ADVISOR");

            // Assigned service advisor
            table.integer("advisor_id")
                .nullable();

            table.foreign(["company_id", "advisor_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.employees`);

            // Assigned mechanic
            table.integer("mechanic_id")
                .nullable();

            table.foreign(["company_id", "mechanic_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.employees`);

            // Service bay
            table.text("bay")
                .nullable();

            // Inspection details
            table.text("inspection_notes")
                .nullable();

            // Estimated service amount
            table.decimal("estimate", 14, 2)
                .nullable();

            // Vehicle entry time
            table.timestamp("entry_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            // Vehicle exit time
            table.timestamp("exit_at", { useTz: true })
                .nullable();

            // Record timestamps
            table.timestamp("created_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            table.timestamp("updated_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            // Required for company-scoped foreign keys
            table.unique(
                ["company_id", "id"],
                "job_cards_company_id_id_uq"
            );

            // Allowed job statuses
            table.check(
                `status IN (
                    'WAITING_ADVISOR',
                    'INSPECTION',
                    'ON_BAY',
                    'READY_FOR_DELIVERY',
                    'COMPLETED'
                )`,
                [],
                "job_cards_status_check"
            );

            // Allowed service categories
            table.check(
                `job_type IS NULL OR job_type IN (
                    'warranty',
                    'accidental',
                    'quick_repair',
                    'service'
                )`,
                [],
                "job_cards_job_type_check"
            );

            // Prevent empty vehicle number
            table.check(
                `trim(plate) <> ''`,
                [],
                "job_cards_plate_check"
            );

            // Prevent negative estimate
            table.check(
                "estimate IS NULL OR estimate >= 0",
                [],
                "job_cards_estimate_check"
            );

            // Validate vehicle exit
            table.check(
                `exit_at IS NULL OR (
                    exit_at >= entry_at
                    AND status = 'COMPLETED'
                )`,
                [],
                "job_cards_exit_check"
            );

            // Indexes
            table.index(
                ["company_id", "branch_id", "status"],
                "job_cards_status_idx"
            );

            table.index(
                ["company_id", "advisor_id", "status"],
                "job_cards_advisor_idx"
            );

            table.index(
                ["company_id", "mechanic_id", "status"],
                "job_cards_mechanic_idx"
            );
        });

    // Prevent duplicate open job cards for the same vehicle
    await knex.raw(`
        CREATE UNIQUE INDEX job_cards_open_plate_uq
        ON ${DB_SCHEMA}.job_cards (
            company_id,
            branch_id,
            (UPPER(REGEXP_REPLACE(
                plate, '[[:space:]-]+', '', 'g'
            )))
        )
        WHERE exit_at IS NULL
    `);
}

export async function down(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("job_cards");

}