
const DB_SCHEMA = "app_test";

export async function up(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .createTable("employees", (table) => {

      table.increments("id");

      table.integer("company_id")
        .notNullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.companies`);

      table.integer("branch_id")
        .notNullable();

      table.foreign(["company_id", "branch_id"])
        .references(["company_id", "id"])
        .inTable(`${DB_SCHEMA}.branches`);

      table.integer("user_id")
        .nullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.users`);

      table.text("device_code")
        .notNullable();

      table.text("name")
        .notNullable();

      table.text("role")
        .notNullable();

      table.boolean("is_active")
        .notNullable()
        .defaultTo(true);

      table.integer("created_by")
        .nullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.users`);

      table.timestamp("created_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.timestamp("updated_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.unique(
        ["company_id", "id"],
        "employees_company_id_id_uq"
      );

      table.unique(
        ["company_id", "device_code"],
        "employees_device_code_uq"
      );

      table.check(
        "role IN ('advisor', 'engineer')",
        [],
        "employees_role_check"
      );

      table.check(
        "trim(device_code) <> '' AND trim(name) <> ''",
        [],
        "employees_required_fields_check"
      );

      table.index(
        ["company_id", "branch_id", "role", "is_active"],
        "employees_staff_lookup_idx"
      );
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .dropTableIfExists("employees");
}
