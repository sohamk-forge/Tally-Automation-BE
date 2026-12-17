const DB_SCHEMA = process.env.DB_SCHEMA || "app_test";

export async function up(knex) {
    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("finance_schemes", (table) => {
            table.dropColumn("do_number");
        });
}

export async function down(knex) {
    throw new Error(
        "Cannot automatically restore removed DO numbers. Restore from backup."
    );
}