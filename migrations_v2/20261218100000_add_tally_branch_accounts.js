// Per-branch Tally names. The IT Team sets these when it creates or edits a branch.
// tally_cash_ledger already exists (20261128100002).

export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("branches", (table) => {
    table.text("tally_customer_group");
    table.text("tally_bank_ledger");
    table.text("tally_godown");
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("branches", (table) => {
    table.dropColumn("tally_customer_group");
    table.dropColumn("tally_bank_ledger");
    table.dropColumn("tally_godown");
  });
}
