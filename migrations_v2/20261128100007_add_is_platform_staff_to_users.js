export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("users", (table) => {
    table.boolean("is_platform_staff")
      .notNullable()
      .defaultTo(false);
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("users", (table) => {
    table.dropColumn("is_platform_staff");
  });
}