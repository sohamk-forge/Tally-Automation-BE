export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("role_pages", (table) => {
    table.integer("role_id")
      .notNullable()
      .references("id")
      .inTable("app_test.roles")
      .onDelete("CASCADE");

    table.text("page_key")
      .notNullable()
      .references("key")
      .inTable("app_test.pages");

    table.boolean("can_view")
      .notNullable()
      .defaultTo(true);

    table.boolean("can_edit")
      .notNullable()
      .defaultTo(false);

    table.boolean("can_push")
      .notNullable()
      .defaultTo(false);

    table.primary(["role_id", "page_key"]);
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("role_pages");
}