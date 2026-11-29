// Stock item sync now also pulls Part No, Mailing Name and the item's
// batch allocations (batch name, godown, opening qty/value/rate, dates).
// Batches are stored as a JSON array on the item row.
export async function up(knex) {
  await knex.schema
    .withSchema("app_test")
    .alterTable("stock_group_summary", (table) => {
      table.string("part_no");
      table.string("mailing_name");
      table.jsonb("batches").notNullable().defaultTo(knex.raw("'[]'::jsonb"));
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema("app_test")
    .alterTable("stock_group_summary", (table) => {
      table.dropColumn("part_no");
      table.dropColumn("mailing_name");
      table.dropColumn("batches");
    });
}
