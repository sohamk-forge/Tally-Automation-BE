const DB_SCHEMA = "app_test";

export async function up(knex) {
    await knex.schema.withSchema(DB_SCHEMA).alterTable("bookings", (table) => {
        table.timestamp("delivery_required_at", { useTz: true }).nullable();
    });
}

export async function down(knex) {
    await knex.schema.withSchema(DB_SCHEMA).alterTable("bookings", (table) => {
        table.dropColumn("delivery_required_at");
    });
}
