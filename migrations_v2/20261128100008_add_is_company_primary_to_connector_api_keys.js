export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("connector_api_keys", (table) => {
    table.boolean("is_company_primary")
      .notNullable()
      .defaultTo(false);
  });

  await knex.raw(`
    CREATE UNIQUE INDEX connector_primary_uq
    ON app_test.connector_api_keys (company_id)
    WHERE is_company_primary AND revoked_at IS NULL
  `);
}

export async function down(knex) {
  await knex.raw(`
    DROP INDEX IF EXISTS app_test.connector_primary_uq
  `);

  await knex.schema.withSchema("app_test").alterTable("connector_api_keys", (table) => {
    table.dropColumn("is_company_primary");
  });
}