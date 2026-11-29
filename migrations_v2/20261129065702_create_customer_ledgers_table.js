
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("customer_ledgers", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("booking_id").notNullable();

    table.foreign(["company_id", "booking_id"])
      .references(["company_id", "id"])
      .inTable("app_test.bookings");

    table.text("kind").notNullable();

    table.text("ledger_name").notNullable();

    table.text("push_ledger_id").nullable();

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(
      ["company_id", "booking_id", "kind"],
      "customer_ledgers_booking_kind_uq"
    );

    table.check(
      "kind IN ('vehicle', 'rto', 'accessories')",
      [],
      "customer_ledgers_kind_check"
    );

    table.check(
      "ledger_name <> ''",
      [],
      "customer_ledgers_name_check"
    );
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("customer_ledgers");
}
