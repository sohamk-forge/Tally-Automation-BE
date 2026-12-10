
// Lets a stock journal line produce a different item than it consumes
// (item conversion). NULL means "same as stock_item_name".
export async function up(knex) {
  const schema = process.env.DB_SCHEMA || "app_test";
  await knex.schema.withSchema(schema)
    .alterTable("push_stock_journal_entries", (table) => {
      table.string("to_stock_item_name");
    });
}

export async function down(knex) {
  const schema = process.env.DB_SCHEMA || "app_test";
  await knex.schema.withSchema(schema)
    .alterTable("push_stock_journal_entries", (table) => {
      table.dropColumn("to_stock_item_name");
    });
}
