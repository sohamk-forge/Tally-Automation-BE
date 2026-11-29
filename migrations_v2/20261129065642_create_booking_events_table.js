
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("booking_events", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("booking_id").notNullable();

    table.foreign(["company_id", "booking_id"])
      .references(["company_id", "id"])
      .inTable("app_test.bookings");

    table.text("from_stage").nullable();

    table.text("to_stage").notNullable();

    table.integer("by_user")
      .nullable()
      .references("id")
      .inTable("app_test.users");

    table.text("note").nullable();

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.check(
      "to_stage <> ''",
      [],
      "booking_events_to_stage_check"
    );
  });

  await knex.raw(`
    CREATE INDEX booking_events_booking_idx
    ON app_test.booking_events (company_id, booking_id, created_at)
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("booking_events");
}
