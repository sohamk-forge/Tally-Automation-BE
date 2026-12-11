
const DB_SCHEMA = "app_test";

export async function up(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .createTable("attendance_logs", (table) => {

      table.increments("id");

      table.integer("company_id")
        .notNullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.companies`);

      table.integer("employee_id")
        .notNullable();

      table.date("attendance_date")
        .notNullable();

      table.foreign([
        "company_id",
        "employee_id",
        "attendance_date"
      ])
        .references([
          "company_id",
          "employee_id",
          "attendance_date"
        ])
        .inTable(`${DB_SCHEMA}.employee_attendance`);

      table.text("action")
        .notNullable();

      table.text("previous_status")
        .nullable();

      table.text("new_status")
        .notNullable();

      table.text("source")
        .notNullable();

      table.text("reason")
        .nullable();

      table.integer("performed_by")
        .nullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.users`);

      table.jsonb("metadata")
        .nullable();

      table.timestamp("created_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.check(
        "action IN ('biometric_sync', " +
        "'manual_override', 'override_removed')",
        [],
        "attendance_logs_action_check"
      );

      table.check(
        "previous_status IS NULL OR " +
        "previous_status IN ('unknown', 'present', " +
        "'absent', 'checked_out')",
        [],
        "attendance_logs_previous_status_check"
      );

      table.check(
        "new_status IN ('unknown', 'present', " +
        "'absent', 'checked_out')",
        [],
        "attendance_logs_new_status_check"
      );

      table.check(
        "source IN ('biometric', 'manual')",
        [],
        "attendance_logs_source_check"
      );

      table.check(
        "(action = 'biometric_sync' " +
        "AND source = 'biometric') OR " +
        "(action IN ('manual_override', 'override_removed') " +
        "AND source = 'manual' " +
        "AND performed_by IS NOT NULL " +
        "AND reason IS NOT NULL " +
        "AND trim(reason) <> '')",
        [],
        "attendance_logs_action_source_check"
      );

      table.index(
        ["company_id", "employee_id", "attendance_date"],
        "attendance_logs_employee_date_idx"
      );

      table.index(
        ["company_id", "created_at"],
        "attendance_logs_company_time_idx"
      );
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .dropTableIfExists("attendance_logs");
}
