export async function up(knex) {
    await knex.schema
        .withSchema("app_test")
        .alterTable("bookings", (table) => {
            table.text("batch_no").nullable();
        });
}

export async function down(knex) {
    await knex.schema
        .withSchema("app_test")
        .alterTable("bookings", (table) => {
            table.dropColumn("batch_no");
        });
}