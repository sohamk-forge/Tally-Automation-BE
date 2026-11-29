/**
 * Bill-wise allocation for Receipts pushed from bank statements.
 *
 * - ledgers.is_billwise / all_ledger_details.is_billwise: Tally's ISBILLWISEON
 *   flag per ledger (/ledgers writes the first, the company sync the second).
 * - party_bills: each debtor's outstanding bills as last synced from Tally
 *   (pending_amount = Bill CLOSINGBALANCE).
 * - contra_vouchers.bill_allocations: the allocation lines pushed with a receipt.
 * - bank_statement_drafts.bill_allocations: unsent allocation picks (JSON text).
 *
 * Every step is guarded so a partially applied run can be re-run.
 */

const SCHEMA = "app_test";

export async function up(knex) {
  const s = () => knex.schema.withSchema(SCHEMA);

  if (!(await s().hasColumn("ledgers", "is_billwise"))) {
    await s().alterTable("ledgers", (table) => {
      table.boolean("is_billwise").notNullable().defaultTo(false);
    });
  }

  if (!(await s().hasColumn("all_ledger_details", "is_billwise"))) {
    await s().alterTable("all_ledger_details", (table) => {
      table.boolean("is_billwise").notNullable().defaultTo(false);
    });
  }

  if (!(await s().hasTable("party_bills"))) {
    await s().createTable("party_bills", (table) => {
      table.increments("id").primary();

      table.integer("company_id")
        .unsigned()
        .notNullable()
        .references("id")
        .inTable(`${SCHEMA}.companies`)
        .onDelete("CASCADE");

      table.text("party_ledger_name").notNullable();
      table.text("bill_name").notNullable();
      table.date("bill_date");
      table.date("due_date").nullable();
      table.decimal("opening_amount", 14, 2);
      table.decimal("pending_amount", 14, 2);
      table.timestamp("synced_at", { useTz: true }).defaultTo(knex.fn.now());

      table.unique(["company_id", "party_ledger_name", "bill_name"]);
      table.index(["company_id", "party_ledger_name"]);
    });
  }

  if (!(await s().hasColumn("contra_vouchers", "bill_allocations"))) {
    await s().alterTable("contra_vouchers", (table) => {
      table.jsonb("bill_allocations").nullable();
    });
  }

  if (!(await s().hasColumn("bank_statement_drafts", "bill_allocations"))) {
    await s().alterTable("bank_statement_drafts", (table) => {
      table.text("bill_allocations").nullable();
    });
  }
}

export async function down(knex) {
  const s = () => knex.schema.withSchema(SCHEMA);

  if (await s().hasColumn("bank_statement_drafts", "bill_allocations")) {
    await s().alterTable("bank_statement_drafts", (table) => {
      table.dropColumn("bill_allocations");
    });
  }

  if (await s().hasColumn("contra_vouchers", "bill_allocations")) {
    await s().alterTable("contra_vouchers", (table) => {
      table.dropColumn("bill_allocations");
    });
  }

  await s().dropTableIfExists("party_bills");

  if (await s().hasColumn("all_ledger_details", "is_billwise")) {
    await s().alterTable("all_ledger_details", (table) => {
      table.dropColumn("is_billwise");
    });
  }

  if (await s().hasColumn("ledgers", "is_billwise")) {
    await s().alterTable("ledgers", (table) => {
      table.dropColumn("is_billwise");
    });
  }
}
