export async function up(knex) {
  const hasAlias = await knex.schema
    .withSchema("app_test")
    .hasColumn("stock_group_summary", "alias_name");
  const hasPartNumber = await knex.schema
    .withSchema("app_test")
    .hasColumn("stock_group_summary", "part_number");

  await knex.schema
    .withSchema("app_test")
    .alterTable("stock_group_summary", (table) => {
      if (!hasAlias) table.text("alias_name");
      if (!hasPartNumber) table.text("part_number");
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema("app_test")
    .alterTable("stock_group_summary", (table) => {
      table.dropColumn("alias_name");
      table.dropColumn("part_number");
    });
}
