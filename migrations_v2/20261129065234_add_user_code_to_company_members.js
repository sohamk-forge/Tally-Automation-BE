
export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("company_members", (table) => {
    table.text("user_code").nullable();
  });

  await knex.raw(`
    CREATE UNIQUE INDEX company_members_user_code_uq
    ON app_test.company_members (company_id, lower(user_code))
    WHERE user_code IS NOT NULL
  `);
}

export async function down(knex) {
  await knex.raw(`
    DROP INDEX IF EXISTS app_test.company_members_user_code_uq
  `);

  await knex.schema.withSchema("app_test").alterTable("company_members", (table) => {
    table.dropColumn("user_code");
  });
}
