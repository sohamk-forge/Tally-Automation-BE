const DB_SCHEMA = "app_test";

// Closing stock per item, godown and batch, replaced on every batch sync.
export async function up(knex) {
  await knex.schema.withSchema(DB_SCHEMA).createTable("stock_batches", (table) => {
    table.increments("id").primary();
    table.integer("company_id").notNullable();
    table.text("item_name").notNullable();
    table.text("godown_name").notNullable();
    table.text("batch_no").notNullable();
    table.decimal("quantity", 18, 4).notNullable();
    table.text("unit");
    table.timestamp("synced_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.index(["company_id", "item_name"]);
  });
}

export async function down(knex) {
  await knex.schema.withSchema(DB_SCHEMA).dropTableIfExists("stock_batches");
}
