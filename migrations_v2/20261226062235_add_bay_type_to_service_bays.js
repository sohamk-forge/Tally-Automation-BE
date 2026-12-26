const DB_SCHEMA = "app_test";

export async function up(knex) {
    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("service_bays", (table) => {
            table.text("bay_type").nullable();
        });
}

export async function down(knex) {
    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("service_bays", (table) => {
            table.dropColumn("bay_type");
        });
}