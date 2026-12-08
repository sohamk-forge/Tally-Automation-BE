const DB_SCHEMA = "app_test";

export async function up(knex) {
    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("brokers", (table) => {

            table.increments("id");

            table.integer("company_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.companies`);

            table.text("name").notNullable();

            table.text("mobile").nullable();

            table.text("address").nullable();

            table.boolean("is_active")
                .notNullable()
                .defaultTo(true);

            table.integer("created_by")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.unique(["company_id", "id"]);

            table.timestamps(true, true);
        });
}

export async function down(knex) {
    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("brokers");
}