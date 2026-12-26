const DB_SCHEMA = "app_test";

export async function up(knex) {
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.service_bays
        ADD CONSTRAINT service_bays_bay_type_check
        CHECK (
            bay_type IS NULL
            OR bay_type IN (
                'quick_repair',
                'service',
                'insurance_warranty'
            )
        )
    `);
}

export async function down(knex) {
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.service_bays
        DROP CONSTRAINT service_bays_bay_type_check
    `);
}