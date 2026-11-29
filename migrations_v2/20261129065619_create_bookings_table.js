
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("bookings", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("customer_id").notNullable();

    table.integer("branch_id").notNullable();


    table.integer("model_id").notNullable();

    table.foreign(["company_id", "customer_id"])
      .references(["company_id", "id"])
      .inTable("app_test.customers");

    table.foreign(["company_id", "branch_id"])
      .references(["company_id", "id"])
      .inTable("app_test.branches");

    table.foreign(["company_id", "model_id"])
      .references(["company_id", "id"])
      .inTable("app_test.vehicle_models");

    table.integer("executive_user_id")
       .notNullable()
       .references("id")
       .inTable("app_test.users");

    table.text("colour").notNullable();

    table.jsonb("price_snapshot").notNullable();

    table.jsonb("accessories")
      .notNullable()
      .defaultTo("[]");

    table.decimal("total", 14, 2).notNullable();

    table.decimal("booking_amount", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.text("payment_type").nullable();

    table.integer("finance_scheme_id").nullable();

    table.foreign(["company_id", "finance_scheme_id"])
      .references(["company_id", "id"])
      .inTable("app_test.finance_schemes");

    table.jsonb("finance_snapshot").nullable();

    table.decimal("advance", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("financed", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.integer("tenure").nullable();

    table.decimal("rate", 14, 2).nullable();

    table.text("fame_status").nullable();

    table.text("fame_ref").nullable();

    table.text("fame_remarks").nullable();

    table.text("engine_no").nullable();

    table.text("battery_no").nullable();

    table.text("key_no").nullable();

    table.text("chassis_no").nullable();

    table.text("stage").notNullable();

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(["company_id", "id"]);

    table.check(
      "total >= 0 AND booking_amount >= 0 AND advance >= 0 AND financed >= 0",
      [],
      "bookings_amount_check"
    );

    table.check(
      "tenure IS NULL OR tenure > 0",
      [],
      "bookings_tenure_check"
    );
  });

  await knex.raw(`
    CREATE INDEX bookings_customer_idx
    ON app_test.bookings (company_id, customer_id)
  `);

  await knex.raw(`
    CREATE INDEX bookings_branch_stage_idx
    ON app_test.bookings (company_id, branch_id, stage)
  `);

  await knex.raw(`
    CREATE INDEX bookings_executive_idx
    ON app_test.bookings (company_id, executive_user_id)
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("bookings");
}
