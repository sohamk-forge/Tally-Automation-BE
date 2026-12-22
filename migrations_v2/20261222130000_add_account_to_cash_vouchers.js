// The cash ledger a voucher is on: "Cash", or a branch's Tally cash ledger.

export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("cash_payment_vouchers", (table) => {
    table.string("account", 200).notNullable().defaultTo("Cash");
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("cash_payment_vouchers", (table) => {
    table.dropColumn("account");
  });
}
