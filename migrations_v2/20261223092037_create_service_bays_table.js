const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("service_bays", (table) => {

            table.increments("id");

            table.integer("company_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.companies`);

            table.integer("branch_id")
                .notNullable();

            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.branches`);

            // Bay identification
            table.text("bay_code")
                .notNullable();

            table.boolean("is_active")
                .notNullable()
                .defaultTo(true);

            table.timestamp("created_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            table.timestamp("updated_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            // Prevent duplicate bays in the same branch
            table.unique(
                ["company_id", "branch_id", "bay_code"],
                "service_bays_company_branch_code_uq"
            );

            table.check(
                "trim(bay_code) <> ''",
                [],
                "service_bays_code_check"
            );
        });

    // Ensure assigned bay belongs to the same company and branch
    await knex.raw(`

        ALTER TABLE ${DB_SCHEMA}.job_cards

        ADD CONSTRAINT job_cards_bay_fk

        FOREIGN KEY (
            company_id,
            branch_id,
            bay
        )

        REFERENCES ${DB_SCHEMA}.service_bays (
            company_id,
            branch_id,
            bay_code
        )
    `);

    // ON_BAY jobs must have a mechanic and bay
    await knex.raw(`

        ALTER TABLE ${DB_SCHEMA}.job_cards

        ADD CONSTRAINT job_cards_on_bay_check

        CHECK (
            status <> 'ON_BAY'
            OR (
                mechanic_id IS NOT NULL
                AND bay IS NOT NULL
            )
        )
    `);

    // Prevent assigning two active jobs to the same bay
    await knex.raw(`

        CREATE UNIQUE INDEX job_cards_active_bay_uq

        ON ${DB_SCHEMA}.job_cards (
            company_id,
            branch_id,
            bay
        )

        WHERE status = 'ON_BAY'
    `);
}

export async function down(knex) {

    await knex.raw(`
        DROP INDEX IF EXISTS
            ${DB_SCHEMA}.job_cards_active_bay_uq
    `);

    await knex.raw(`

        ALTER TABLE ${DB_SCHEMA}.job_cards

        DROP CONSTRAINT job_cards_on_bay_check,

        DROP CONSTRAINT job_cards_bay_fk
    `);

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("service_bays");
}