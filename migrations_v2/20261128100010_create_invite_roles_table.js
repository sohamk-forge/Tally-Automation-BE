export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("invites", (table) => {
    // Which company the invite is for. Nullable: older invites have none.
    table.integer("company_id")
      .references("id")
      .inTable("app_test.companies");
  });

  await knex.schema.withSchema("app_test").createTable("invite_roles", (table) => {
    table.integer("invite_id")
      .notNullable()
      .references("id")
      .inTable("app_test.invites")
      .onDelete("CASCADE");

    table.integer("role_id")
      .notNullable()
      .references("id")
      .inTable("app_test.roles");

    table.integer("branch_id")
      .references("id")
      .inTable("app_test.branches");
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("invite_roles");

  await knex.schema.withSchema("app_test").alterTable("invites", (table) => {
    table.dropColumn("company_id");
  });
}