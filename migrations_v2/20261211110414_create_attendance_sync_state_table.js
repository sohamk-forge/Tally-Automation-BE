
const DB_SCHEMA = "app_test";

export async function up(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .createTable("attendance_sync_state", (table) => {

      table.increments("id");

      table.integer("company_id")
        .notNullable()
        .references("id")
        .inTable(`${DB_SCHEMA}.companies`);

      table.text("last_record")
        .nullable();

      table.timestamp("last_synced_at", { useTz: true })
        .nullable();

      table.timestamp("last_attempt_at", { useTz: true })
        .nullable();

      table.text("sync_status")
        .notNullable()
        .defaultTo("pending");

      table.integer("records_synced")
        .notNullable()
        .defaultTo(0);

      table.text("error_message")
        .nullable();

      table.timestamp("created_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.timestamp("updated_at", { useTz: true })
        .notNullable()
        .defaultTo(knex.fn.now());

      table.unique(
        ["company_id"],
        "attendance_sync_company_uq"
      );

      table.check(
        "sync_status IN ('pending', 'processing', 'success', 'failed')",
        [],
        "attendance_sync_status_check"
      );

      table.check(
        "records_synced >= 0",
        [],
        "attendance_sync_records_check"
      );
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema(DB_SCHEMA)
    .dropTableIfExists("attendance_sync_state");
}
