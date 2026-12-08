export async function up(knex) {

    await knex.raw(`
        CREATE UNIQUE INDEX brokers_company_mobile_uq
        ON app_test.brokers (company_id, mobile)
        WHERE mobile IS NOT NULL
    `);
}

export async function down(knex) {

    await knex.raw(`
        DROP INDEX IF EXISTS
        app_test.brokers_company_mobile_uq
    `);
}