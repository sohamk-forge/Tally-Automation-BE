export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("member_roles", (table) => {
    table.increments("id");

    table.integer("company_id").notNullable();

    table.integer("user_id")
      .notNullable()
      .references("id")
      .inTable("app_test.users");

    table.integer("role_id").notNullable();

    table.integer("branch_id");

    table.integer("granted_by")
      .references("id")
      .inTable("app_test.users");

    table.timestamp("granted_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("revoked_at", { useTz: true });

    table.foreign(["company_id", "role_id"])
      .references(["company_id", "id"])
      .inTable("app_test.roles");

    table.foreign(["company_id", "branch_id"])
      .references(["company_id", "id"])
      .inTable("app_test.branches");
  });

  await knex.raw(`
    CREATE UNIQUE INDEX member_roles_active_uq
    ON app_test.member_roles (
      user_id,
      role_id,
      COALESCE(branch_id, 0)
    )
    WHERE revoked_at IS NULL
  `);
}

export async function down(knex) {
  await knex.schema.withSchema("app_test").dropTableIfExists("member_roles");
}