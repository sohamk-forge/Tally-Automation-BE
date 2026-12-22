export async function up(knex) {
  await knex.schema.withSchema("app_test").alterTable("sales_invoice_extractions", t => {
    t.integer("vehicle_booking_id").nullable();
    t.jsonb("vehicle_booking_snapshot").nullable();
    t.foreign(["company_id", "vehicle_booking_id"], "sales_vehicle_booking_fk")
      .references(["company_id", "id"]).inTable("app_test.bookings").onDelete("RESTRICT");
    t.unique(["company_id", "vehicle_booking_id"], "sales_vehicle_booking_uq");
    t.check("(vehicle_booking_id IS NULL) = (vehicle_booking_snapshot IS NULL)", [], "sales_vehicle_snapshot_check");
  });
  await knex.raw(`
    CREATE UNIQUE INDEX sales_booking_connector_attempt_uq
    ON app_test.connector_jobs ((payload->>'invoice_id'))
    WHERE job_type = 'sales_invoice' AND payload->>'vehicle_booking_id' IS NOT NULL
  `);
}

export async function down(knex) {
  // Do not silently discard the association of an already-created voucher.
  const result = await knex("sales_invoice_extractions").withSchema("app_test")
    .whereNotNull("vehicle_booking_id").first("id");
  if (result) throw new Error("Booking-linked invoices exist; reconcile them before rolling back");
  await knex.raw("DROP INDEX IF EXISTS app_test.sales_booking_connector_attempt_uq");
  await knex.schema.withSchema("app_test").alterTable("sales_invoice_extractions", t => {
    t.dropChecks("sales_vehicle_snapshot_check");
    t.dropUnique(["company_id", "vehicle_booking_id"], "sales_vehicle_booking_uq");
    t.dropForeign(["company_id", "vehicle_booking_id"], "sales_vehicle_booking_fk");
    t.dropColumn("vehicle_booking_snapshot");
    t.dropColumn("vehicle_booking_id");
  });
}
