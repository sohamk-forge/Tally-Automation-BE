export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("branch_pages", (table) => {
    table.integer("branch_id")
      .notNullable()
      .references("id")
      .inTable("branches")
      .onDelete("CASCADE");

    table.text("page_key")
      .notNullable()
      .references("key")
      .inTable("pages");

    table.boolean("enabled").notNullable();

    table.primary(["branch_id", "page_key"]);
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("branch_pages");
}