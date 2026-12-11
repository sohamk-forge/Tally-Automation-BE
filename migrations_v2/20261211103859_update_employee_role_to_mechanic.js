
const DB_SCHEMA = "app_test";

export async function up(knex) {
  // Remove existing role constraint
  await knex.raw(`
    ALTER TABLE "${DB_SCHEMA}"."employees"
    DROP CONSTRAINT employees_role_check
  `);

  // Update existing engineer records
  await knex("employees")
    .withSchema(DB_SCHEMA)
    .where("role", "engineer")
    .update({
      role: "mechanic",
      updated_at: knex.fn.now()
    });

  // Add updated role constraint
  await knex.raw(`
    ALTER TABLE "${DB_SCHEMA}"."employees"
    ADD CONSTRAINT employees_role_check
    CHECK (role IN ('advisor', 'mechanic'))
  `);
}

export async function down(knex) {
  await knex.raw(`
    ALTER TABLE "${DB_SCHEMA}"."employees"
    DROP CONSTRAINT employees_role_check
  `);

  await knex("employees")
    .withSchema(DB_SCHEMA)
    .where("role", "mechanic")
    .update({
      role: "engineer",
      updated_at: knex.fn.now()
    });

  await knex.raw(`
    ALTER TABLE "${DB_SCHEMA}"."employees"
    ADD CONSTRAINT employees_role_check
    CHECK (role IN ('advisor', 'engineer'))
  `);
}
