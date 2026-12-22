// Per company: where bank statement vouchers carry their narration in Tally.
// settings = { payment|receipt|contra: { place, line } }, see services/bankNarrationRules.js.

export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("banking_narration_settings", (table) => {
    table.integer("company_id").primary();
    table.jsonb("settings").notNullable();
    table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("banking_narration_settings");
}
