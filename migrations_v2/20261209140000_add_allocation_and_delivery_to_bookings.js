const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            table.timestamp("allocated_at", { useTz: true }).nullable();

            table.integer("allocated_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamp("delivered_at", { useTz: true }).nullable();

            table.integer("delivered_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);
        });

    // A chassis number goes to one booking only
    await knex.raw(`
        CREATE UNIQUE INDEX bookings_company_chassis_uidx
        ON ${DB_SCHEMA}.bookings (company_id, chassis_no)
        WHERE chassis_no IS NOT NULL
    `);

    // Owner-approved bookings waiting for the manager
    await knex.raw(`
        CREATE INDEX bookings_allocation_pending_idx
        ON ${DB_SCHEMA}.bookings (company_id, branch_id)
        WHERE owner_request_status = 'approved' AND allocated_at IS NULL
    `);
}

export async function down(knex) {

    await knex.raw(`
        DROP INDEX IF EXISTS ${DB_SCHEMA}.bookings_allocation_pending_idx
    `);

    await knex.raw(`
        DROP INDEX IF EXISTS ${DB_SCHEMA}.bookings_company_chassis_uidx
    `);

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {
            table.dropColumns(
                "allocated_at",
                "allocated_by",
                "delivered_at",
                "delivered_by"
            );
        });
}
