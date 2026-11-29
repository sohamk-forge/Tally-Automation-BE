
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("vehicle_models", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.text("name").notNullable();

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
      "vehicle_models_name_check"
    );
  });

  await knex.raw(`
    CREATE UNIQUE INDEX vehicle_models_name_uq
    ON app_test.vehicle_models (company_id, lower(name))
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("vehicle_models");
}
