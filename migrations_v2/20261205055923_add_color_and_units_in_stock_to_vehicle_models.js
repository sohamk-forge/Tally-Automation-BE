export async function up(knex) {
    await knex.schema
        .withSchema("app_test")
        .alterTable("vehicle_models", (table) => {

            table.text("color").nullable();

            table.integer("units_in_stock")
                .notNullable()
                .defaultTo(0);

            table.check(
                "units_in_stock >= 0",
                [],
                "vehicle_models_stock_check"
            );

            table.check(
                "color IS NULL OR TRIM(color) <> ''",
                [],
                "vehicle_models_color_check"
            );
        });
}

export async function down(knex) {
    await knex.schema
        .withSchema("app_test")
        .alterTable("vehicle_models", (table) => {

            table.dropChecks([
                "vehicle_models_stock_check",
                "vehicle_models_color_check"
            ]);

            table.dropColumn("color");
            table.dropColumn("units_in_stock");
        });
}