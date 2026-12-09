export async function up(knex) {
  await knex.schema
    .withSchema("app_test")
    .alterTable("customers", (table) => {
      table.string("aadhaar_last_four", 4).nullable();

      table.check(
        "aadhaar_last_four IS NULL OR aadhaar_last_four ~ '^[0-9]{4}$'",
        [],
        "customers_aadhaar_last_four_check"
      );
    });
}

export async function down(knex) {
  await knex.schema
    .withSchema("app_test")
    .alterTable("customers", (table) => {
      table.dropChecks([
        "customers_aadhaar_last_four_check"
      ]);

      table.dropColumn("aadhaar_last_four");
    });
}