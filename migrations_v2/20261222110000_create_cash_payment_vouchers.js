// One cash Payment voucher per company per day, kept as a draft until it is pushed.
// Pushing writes contra_vouchers rows that point back through cash_voucher_id.

export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("cash_payment_vouchers", (table) => {
    table.increments("id").primary();
    table.integer("company_id").notNullable();
    table.date("voucher_date").notNullable();
    table.jsonb("lines").notNullable();
    table.text("narration").notNullable().defaultTo("");
    table.integer("version").notNullable().defaultTo(1);
    table.integer("updated_by");
    table.timestamp("updated_at").notNullable().defaultTo(knex.fn.now());
    table.unique(["company_id", "voucher_date"]);
  });
  await knex.schema.withSchema("app_test").alterTable("contra_vouchers", (table) => {
    table.integer("cash_voucher_id");
    table.index(["cash_voucher_id"]);
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("contra_vouchers", (table) => {
    table.dropColumn("cash_voucher_id");
  });
  await knex.schema.withSchema("app_test").dropTableIfExists("cash_payment_vouchers");
}
