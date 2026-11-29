
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("finance_schemes", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.text("bank_name").notNullable();

    table.text("scheme_name").notNullable();

    table.decimal("interest_rate", 14, 2)
      .notNullable();

    table.integer("max_tenure_months")
      .notNullable();

    table.decimal("processing_fee_pct", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.date("start_date").notNullable();

    table.date("end_date").notNullable();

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

    table.unique(["company_id", "id"]);

    table.check(
      "bank_name <> '' AND scheme_name <> ''",
      [],
      "finance_schemes_name_check"
    );

    table.check(
      "interest_rate >= 0 AND interest_rate <= 100",
      [],
      "finance_schemes_interest_rate_check"
    );

    table.check(
      "max_tenure_months > 0",
      [],
      "finance_schemes_tenure_check"
    );

    table.check(
      "processing_fee_pct >= 0 AND processing_fee_pct <= 100",
      [],
      "finance_schemes_processing_fee_check"
    );

    table.check(
      "end_date >= start_date",
      [],
      "finance_schemes_date_check"
    );
  });

  await knex.raw(`
    CREATE INDEX finance_schemes_company_dates_idx
    ON app_test.finance_schemes
    (company_id, start_date, end_date)
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("finance_schemes");
}
