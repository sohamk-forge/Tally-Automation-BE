const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            table.text("exchange_status")
                .notNullable()
                .defaultTo("not_applicable");

            table.integer("broker_id")
                .nullable();

            table.integer("exchange_reviewed_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamp("exchange_reviewed_at", {
                useTz: true
            }).nullable();

            table.text("exchange_remarks")
                .nullable();

            table.integer("exchange_revised_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamp("exchange_revised_at", {
                useTz: true
            }).nullable();

            table.integer("exchange_revision_count")
                .notNullable()
                .defaultTo(0);

            table.foreign([
                "company_id",
                "broker_id"
            ])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.brokers`);
        });

    // Update existing exchange bookings
    await knex.raw(`
        UPDATE ${DB_SCHEMA}.bookings
        SET exchange_status = 'pending'
        WHERE exchange = true
    `);

    // Validate exchange status
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.bookings
        ADD CONSTRAINT bookings_exchange_status_check
        CHECK (
            (
                exchange = false
                AND exchange_status = 'not_applicable'
                AND broker_id IS NULL
            )
            OR
            (
                exchange = true
                AND exchange_status IN (
                    'pending',
                    'approved',
                    'rejected'
                )
                AND (
                    exchange_status <> 'approved'
                    OR broker_id IS NOT NULL
                )
            )
        )
    `);

    await knex.raw(`
        CREATE INDEX bookings_exchange_status_idx
        ON ${DB_SCHEMA}.bookings (
            company_id,
            branch_id,
            exchange_status
        )
    `);
}

export async function down(knex) {

    await knex.raw(`
        DROP INDEX IF EXISTS
        ${DB_SCHEMA}.bookings_exchange_status_idx
    `);

    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.bookings
        DROP CONSTRAINT IF EXISTS
        bookings_exchange_status_check
    `);

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            table.dropForeign([
                "company_id",
                "broker_id"
            ]);

            table.dropColumns(
                "exchange_status",
                "broker_id",
                "exchange_reviewed_by",
                "exchange_reviewed_at",
                "exchange_remarks",
                "exchange_revised_by",
                "exchange_revised_at",
                "exchange_revision_count"
            );
        });
}