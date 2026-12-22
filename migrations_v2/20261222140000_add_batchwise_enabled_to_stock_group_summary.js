// NULL = the stock item's batch setting has not been verified from Tally yet.
export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("stock_group_summary", (table) => {
    table.boolean("batchwise_enabled").nullable();
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("stock_group_summary", (table) => {
    table.dropColumn("batchwise_enabled");
  });
}
