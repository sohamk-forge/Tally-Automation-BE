export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("roles", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.text("key").notNullable();
    table.text("name").notNullable();
    table.text("scope").notNullable();
    table.text("managed_by").notNullable();

    table.boolean("is_system")
      .notNullable()
      .defaultTo(false);

    table.boolean("is_active")
      .notNullable()
      .defaultTo(true);

    table.unique(["company_id", "id"]);
    table.unique(["company_id", "key"]);

    table.check(
      "scope IN ('company', 'branch')",
      [],
      "roles_scope_check"
    );

    table.check(
      "managed_by IN ('platform', 'company')",
      [],
      "roles_managed_by_check"
    );
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("roles");
}