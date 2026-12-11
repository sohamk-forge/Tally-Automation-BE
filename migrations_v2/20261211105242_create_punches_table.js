
const DB_SCHEMA = "app_test";

export async function up(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .createTable("punches", (table) => {

      table.increments("id");

      table.integer("company_id")
        .notNullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.companies`);

      table.integer("employee_id")
        .notNullable();

      table.foreign(["company_id", "employee_id"])
        .references(["company_id", "id"])
        .inTable(`${DB_SCHEMA}.employees`);

      table.timestamp("punched_at", { useTz: true })
        .notNullable();

      table.text("machine_id")
        .nullable();

      table.text("punch_flag")
        .nullable();

      table.text("source_record_id")
        .nullable();

      table.text("source_table")
        .nullable();

      table.jsonb("raw_data")
        .nullable();

      table.timestamp("created_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.unique(
        ["company_id", "source_table", "source_record_id"],
        "punches_source_record_uq"
      );

      table.index(
        ["company_id", "employee_id", "punched_at"],
        "punches_employee_time_idx"
      );

      table.index(
        ["company_id", "punched_at"],
        "punches_company_time_idx"
      );

      table.check(
        "(source_record_id IS NULL AND source_table IS NULL) OR " +
        "(source_record_id IS NOT NULL AND source_table IS NOT NULL)",
        [],
        "punches_source_pair_check"
      );
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .dropTableIfExists("punches");
}
