
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("upi_requests", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("booking_id").notNullable();

    table.foreign(["company_id", "booking_id"])
      .references(["company_id", "id"])
      .inTable("app_test.bookings");

    table.decimal("amount", 14, 2).notNullable();

    table.text("bank_order_id").notNullable().unique();

    table.text("qr_string").nullable();

    table.text("status").notNullable();

    table.text("utr").nullable();

    table.text("narration").nullable();

    table.jsonb("bank_response").nullable();

    table.integer("receipt_id").nullable();

    table.foreign(["company_id", "receipt_id"])
      .references(["company_id", "id"])
      .inTable("app_test.receipts");

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.check(
      "amount > 0",
      [],
      "upi_requests_amount_check"
    );

    table.check(
      "status <> ''",
      [],
      "upi_requests_status_check"
    );
  });

  await knex.raw(`
    CREATE INDEX upi_requests_booking_idx
    ON app_test.upi_requests (company_id, booking_id)
  `);

  await knex.raw(`
    CREATE INDEX upi_requests_receipt_idx
    ON app_test.upi_requests (company_id, receipt_id)
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("upi_requests");
}
