
const DB_SCHEMA = "app_test";

export async function up(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .createTable("employee_attendance", (table) => {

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

      table.date("attendance_date")
        .notNullable();

      table.timestamp("first_in_at", { useTz: true })
        .nullable();

      table.timestamp("last_out_at", { useTz: true })
        .nullable();

      table.timestamp("last_punch_at", { useTz: true })
        .nullable();

      table.text("attendance_status")
        .notNullable()
        .defaultTo("unknown");

      table.boolean("is_present")
        .notNullable()
        .defaultTo(false);

      table.text("source")
        .notNullable()
        .defaultTo("biometric");

      table.boolean("is_manual_override")
        .notNullable()
        .defaultTo(false);

      table.integer("overridden_by")
        .nullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.users`);

      table.timestamp("overridden_at", { useTz: true })
        .nullable();

      table.text("override_reason")
        .nullable();

      table.timestamp("created_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.timestamp("updated_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.unique(
        ["company_id", "employee_id", "attendance_date"],
        "employee_attendance_daily_uq"
      );

      table.check(
        "attendance_status IN ('unknown', 'present', 'absent', 'checked_out')",
        [],
        "employee_attendance_status_check"
      );

      table.check(
        "source IN ('biometric', 'manual')",
        [],
        "employee_attendance_source_check"
      );

      table.check(
        "(attendance_status = 'present' AND is_present = true) OR " +
        "(attendance_status <> 'present' AND is_present = false)",
        [],
        "employee_attendance_presence_check"
      );

      table.check(
        "(is_manual_override = false AND source = 'biometric') OR " +
        "(is_manual_override = true AND source = 'manual' " +
        "AND overridden_by IS NOT NULL " +
        "AND overridden_at IS NOT NULL " +
        "AND override_reason IS NOT NULL " +
        "AND trim(override_reason) <> '')",
        [],
        "employee_attendance_override_check"
      );

      table.index(
        ["company_id", "attendance_date", "is_present"],
        "employee_attendance_present_idx"
      );
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .dropTableIfExists("employee_attendance");
}
