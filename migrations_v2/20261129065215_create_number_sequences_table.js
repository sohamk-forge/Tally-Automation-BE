
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("number_sequences", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("branch_id").notNullable();

    table.foreign(["company_id", "branch_id"])
      .references(["company_id", "id"])
      .inTable("app_test.branches");

    table.text("kind").notNullable();

    table.integer("year").notNullable();

    table.integer("last_number")
      .notNullable()
      .defaultTo(0);

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(
      ["company_id", "branch_id", "kind", "year"],
      "number_sequences_branch_kind_year_uq"
    );

    table.check(
      "kind IN ('customer', 'receipt')",
      [],
      "number_sequences_kind_check"
    );

    table.check(
      "year >= 2000 AND last_number >= 0",
      [],
      "number_sequences_number_check"
    );
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("number_sequences");
}
