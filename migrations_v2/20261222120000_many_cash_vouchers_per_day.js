// A day can now hold several cash vouchers, each a Payment or a Receipt.
// (The table keeps its first name, cash_payment_vouchers.)

export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("cash_payment_vouchers", (table) => {
    table.dropUnique(["company_id", "voucher_date"]);
    table.string("voucher_type", 10).notNullable().defaultTo("payment");
    table.index(["company_id", "voucher_date"]);
  });
}

// Fails if a day already holds more than one voucher; remove the extras first.
export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("cash_payment_vouchers", (table) => {
    table.dropIndex(["company_id", "voucher_date"]);
    table.dropColumn("voucher_type");
    table.unique(["company_id", "voucher_date"]);
  });
}
