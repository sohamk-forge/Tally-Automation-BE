
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("receipts", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("branch_id").notNullable();

    table.integer("booking_id").notNullable();

    table.integer("customer_id").notNullable();

    table.foreign(["company_id", "branch_id"])
      .references(["company_id", "id"])
      .inTable("app_test.branches");

    table.foreign(["company_id", "booking_id"])
      .references(["company_id", "id"])
      .inTable("app_test.bookings");

    table.foreign(["company_id", "customer_id"])
      .references(["company_id", "id"])
      .inTable("app_test.customers");

    table.text("receipt_no").notNullable();

    table.text("mode").notNullable();

    table.decimal("amount", 14, 2).notNullable();

    table.text("narration").nullable();

    table.text("ref_type").nullable();

    table.text("ref_name").nullable();

    table.text("status")
      .notNullable()
      .defaultTo("queued");

    table.text("voucher_number").nullable();

    table.text("tally_error").nullable();

    table.text("request_key").notNullable();

    table.integer("created_by")
      .nullable()
      .references("id")
      .inTable("app_test.users");

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(
      ["company_id", "request_key"],
      "receipts_request_key_uq"
    );

    table.unique(
      ["company_id", "branch_id", "receipt_no"],
      "receipts_branch_receipt_no_uq"
    );

    table.unique(["company_id", "id"]);

    table.check(
      "mode IN ('cash', 'upi')",
      [],
      "receipts_mode_check"
    );

    table.check(
      "status IN ('queued', 'posted', 'failed')",
      [],
      "receipts_status_check"
    );

    table.check(
      "amount > 0",
      [],
      "receipts_amount_check"
    );
  });

  await knex.raw(`
    CREATE INDEX receipts_booking_idx
    ON app_test.receipts (company_id, booking_id)
  `);

  await knex.raw(`
    CREATE INDEX receipts_daybook_idx
    ON app_test.receipts (company_id, branch_id, created_at)
  `);

  await knex.raw(`
    CREATE INDEX receipts_status_idx
    ON app_test.receipts (company_id, status)
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("receipts");
}
