const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            table.text("owner_request_status")
                .notNullable()
                .defaultTo("none");

            table.text("owner_request_reason").nullable();

            table.integer("owner_requested_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamp("owner_requested_at", { useTz: true })
                .nullable();

            table.integer("owner_reviewed_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamp("owner_reviewed_at", { useTz: true })
                .nullable();

            table.text("owner_remarks").nullable();

            table.integer("owner_request_count")
                .notNullable()
                .defaultTo(0);
        });

    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.bookings
        ADD CONSTRAINT bookings_owner_request_status_check
        CHECK (
            owner_request_status IN (
                'none', 'pending', 'approved', 'rejected'
            )
        )
    `);

    await knex.raw(`
        CREATE INDEX bookings_owner_request_idx
        ON ${DB_SCHEMA}.bookings (company_id, owner_request_status)
        WHERE owner_request_status <> 'none'
    `);
}

export async function down(knex) {

    await knex.raw(`
        DROP INDEX IF EXISTS ${DB_SCHEMA}.bookings_owner_request_idx
    `);

    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.bookings
        DROP CONSTRAINT IF EXISTS bookings_owner_request_status_check
    `);

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {
            table.dropColumns(
                "owner_request_status",
                "owner_request_reason",
                "owner_requested_by",
                "owner_requested_at",
                "owner_reviewed_by",
                "owner_reviewed_at",
                "owner_remarks",
                "owner_request_count"
            );
        });
}
