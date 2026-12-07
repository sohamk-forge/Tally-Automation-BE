const DB_SCHEMA = process.env.DB_SCHEMA || "app_test";

export async function up(knex) {
    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            table.boolean("exchange")
                .notNullable()
                .defaultTo(false);

            table.text("exchange_bike")
                .nullable();

            table.text("exchange_reg_no")
                .nullable();

            table.boolean("exchange_noc")
                .nullable();

            table.boolean("exchange_rc_book")
                .nullable();

            table.decimal("exchange_amount", 14, 2)
                .nullable();
        });
}

export async function down(knex) {
    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            table.dropColumns(
                "exchange",
                "exchange_bike",
                "exchange_reg_no",
                "exchange_noc",
                "exchange_rc_book",
                "exchange_amount"
            );
        });
}