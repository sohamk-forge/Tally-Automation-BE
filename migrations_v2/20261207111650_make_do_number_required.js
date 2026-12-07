const DB_SCHEMA = process.env.DB_SCHEMA || "app_test";

export async function up(knex) {
    await knex.raw(
        `ALTER TABLE ??.??
         ALTER COLUMN do_number SET NOT NULL`,
        [DB_SCHEMA, "finance_schemes"]
    );

    await knex.raw(
        `ALTER TABLE ??.??
         ADD CONSTRAINT finance_schemes_do_number_check
         CHECK (TRIM(do_number) <> '')`,
        [DB_SCHEMA, "finance_schemes"]
    );
}

export async function down(knex) {
    await knex.raw(
        `ALTER TABLE ??.??
         DROP CONSTRAINT finance_schemes_do_number_check`,
        [DB_SCHEMA, "finance_schemes"]
    );

    await knex.raw(
        `ALTER TABLE ??.??
         ALTER COLUMN do_number DROP NOT NULL`,
        [DB_SCHEMA, "finance_schemes"]
    );
}