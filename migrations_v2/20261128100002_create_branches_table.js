export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("branches", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.text("code").notNullable();
    table.text("name").notNullable();

    table.boolean("is_active")
      .notNullable()
      .defaultTo(true);

    table.text("tally_cost_centre");
    table.text("tally_cash_ledger");

    table.integer("created_by")
      .references("id")
      .inTable("app_test.users");

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(["company_id", "id"]);
    table.unique(["company_id", "code"]);

    table.check(
      "code <> '' AND name <> ''",
      [],
      "branches_code_name_check"
    );
  });

  await knex.raw(`
    CREATE UNIQUE INDEX branches_name_uq
    ON app_test.branches (company_id, lower(name))
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("branches");
}