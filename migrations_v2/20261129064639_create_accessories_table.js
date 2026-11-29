
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("accessories", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.text("name").notNullable();

    table.text("brand_type")
      .notNullable()
      .defaultTo("company");

    table.decimal("rate", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.boolean("is_active")
      .notNullable()
      .defaultTo(true);

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(["company_id", "id"]);

    table.check(
      "name <> ''",
      [],
      "accessories_name_check"
    );

    table.check(
      "brand_type IN ('company', 'other')",
      [],
      "accessories_brand_type_check"
    );

    table.check(
      "rate >= 0",
      [],
      "accessories_rate_check"
    );
  });

  await knex.raw(`
    CREATE UNIQUE INDEX accessories_name_uq
    ON app_test.accessories (company_id, lower(name))
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("accessories");
}
