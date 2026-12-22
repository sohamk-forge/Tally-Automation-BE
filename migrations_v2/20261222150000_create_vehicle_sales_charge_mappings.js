// Company-wide, accountant-configured non-stock charge ledgers.
// Actual tax treatment is decided when the accountant reviews the voucher.
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("vehicle_sales_charge_mappings", table => {
    table.increments("id");
    table.integer("company_id").notNullable().references("id").inTable("app_test.companies");
    table.text("charge_type").notNullable();
    table.text("ledger_name").notNullable();
    table.boolean("is_active").notNullable().defaultTo(true);
    table.integer("updated_by").notNullable().references("id").inTable("app_test.users");
    table.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.unique(["company_id", "charge_type"], "vehicle_sales_charge_company_type_uq");
    table.check("charge_type IN ('insurance','rto','handling','hp','ew_tecpac')", [], "vehicle_sales_charge_type_check");
    table.check("length(btrim(ledger_name)) > 0", [], "vehicle_sales_charge_ledger_check");
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("vehicle_sales_charge_mappings");
}
