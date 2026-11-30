// Closing stock of each item in each godown, as Tally reports it at sync time.
// Filled by the GODOWN STOCK sync step; one company's rows are replaced on
// every sync, so synced_at says how fresh the figures are.
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("stock_godown_balance", (table) => {
    table.increments("id").primary();
    table.integer("company_id").notNullable();
    table.string("company_name");
    table.string("godown_name").notNullable();
    table.string("item_name").notNullable();
    table.string("unit");
    table.decimal("closing_qty", 18, 4).notNullable().defaultTo(0);
    table.decimal("closing_rate", 18, 4).notNullable().defaultTo(0);
    table.decimal("closing_value", 18, 2).notNullable().defaultTo(0);
    table.timestamp("synced_at").notNullable().defaultTo(knex.fn.now());
    table.unique(["company_id", "godown_name", "item_name"]);
    table.index(["company_id", "item_name"]);
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("stock_godown_balance");
}
