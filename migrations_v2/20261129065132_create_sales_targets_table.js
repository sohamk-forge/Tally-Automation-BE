
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("sales_targets", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("branch_id").notNullable();

    table.foreign(["company_id", "branch_id"])
      .references(["company_id", "id"])
      .inTable("app_test.branches");

    table.integer("user_id")
      .notNullable()
      .references("id")
      .inTable("app_test.users");

    table.date("month").notNullable();

    table.integer("target_units")
      .notNullable()
      .defaultTo(0);

    table.integer("set_by")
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
      ["company_id", "user_id", "branch_id", "month"],
      "sales_targets_user_branch_month_uq"
    );

    table.check(
      "target_units >= 0",
      [],
      "sales_targets_units_check"
    );
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("sales_targets");
}
