export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("connector_jobs", (table) => {
    table.integer("branch_id")
      .references("id")
      .inTable("app_test.branches");

    table.integer("requested_by_user_id")
      .references("id")
      .inTable("app_test.users");
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").alterTable("connector_jobs", (table) => {
    table.dropColumn("requested_by_user_id");
    table.dropColumn("branch_id");
  });
}