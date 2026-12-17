const DB_SCHEMA = process.env.DB_SCHEMA || "app_test";

export async function up(knex) {
    await knex.raw(`
        CREATE UNIQUE INDEX bookings_company_do_number_uidx
        ON ??.?? (
            company_id,
            LOWER(TRIM(do_number))
        )
        WHERE do_number IS NOT NULL
        AND TRIM(do_number) <> ''
    `, [DB_SCHEMA, "bookings"]);
}

export async function down(knex) {
    await knex.raw(`
        DROP INDEX IF EXISTS ??.??
    `, [DB_SCHEMA, "bookings_company_do_number_uidx"]);
}