// Godown Summary drill-down: each row is either a stock group line (is_group)
// or a stock item line, and items remember the group they sit under.
export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("stock_godown_balance", (table) => {
    table.boolean("is_group").notNullable().defaultTo(false);
    table.text("stock_group");
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("stock_godown_balance", (table) => {
    table.dropColumn("is_group");
    table.dropColumn("stock_group");
  });
}
