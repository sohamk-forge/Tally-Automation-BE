export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("pages", (table) => {
    table.text("key").primary();
    table.text("name").notNullable();
    table.text("module").notNullable();

    table.boolean("branch_scoped")
      .notNullable()
      .defaultTo(true);

    table.boolean("it_grantable")
      .notNullable()
      .defaultTo(false);
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("pages");
}