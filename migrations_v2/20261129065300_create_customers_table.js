
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("customers", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("branch_id").notNullable();

    table.foreign(["company_id", "branch_id"])
      .references(["company_id", "id"])
      .inTable("app_test.branches");

    table.text("customer_code").notNullable();

    table.text("name").notNullable();

    table.text("mobile").notNullable();

    table.date("dob").notNullable();

    table.text("gender").nullable();

    table.text("address").nullable();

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

    table.unique(
      ["company_id", "customer_code"],
      "customers_customer_code_uq"
    );

    table.check(
      "customer_code <> '' AND name <> '' AND mobile <> ''",
      [],
      "customers_required_fields_check"
    );
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("customers");
}
