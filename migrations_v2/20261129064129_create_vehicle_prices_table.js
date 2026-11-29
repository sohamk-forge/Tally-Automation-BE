
export async function up(knex) {
  await knex.schema.withSchema("app_test").createTable("vehicle_prices", (table) => {
    table.increments("id");

    table.integer("company_id")
      .notNullable()
      .references("id")
      .inTable("app_test.companies");

    table.integer("model_id")
      .notNullable();

    table.foreign(["company_id", "model_id"])
      .references(["company_id", "id"])
      .inTable("app_test.vehicle_models");

    table.text("colour").notNullable();

    table.integer("branch_id").nullable();

    table.foreign(["company_id", "branch_id"])
      .references(["company_id", "id"])
      .inTable("app_test.branches");

    table.decimal("ex_showroom", 14, 2).notNullable();

    table.decimal("central_subsidy", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("discount", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("handling", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("insurance", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("rto", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("hp", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("compulsory_acc", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.decimal("ew_tecpac", 14, 2)
      .notNullable()
      .defaultTo(0);

    table.date("effective_from").notNullable();

    table.integer("created_by")
      .nullable()
      .references("id")
      .inTable("app_test.users");

    table.timestamp("created_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.timestamp("updated_at", { useTz: true })
      .notNullable()
      .defaultTo(knex.fn.now());

    table.unique(["company_id", "id"]);

    table.check(
      "colour <> ''",
      [],
      "vehicle_prices_colour_check"
    );

    table.check(
      `ex_showroom >= 0
       AND central_subsidy >= 0
       AND discount >= 0
       AND handling >= 0
       AND insurance >= 0
       AND rto >= 0
       AND hp >= 0
       AND compulsory_acc >= 0
       AND ew_tecpac >= 0`,
      [],
      "vehicle_prices_amount_check"
    );
  });
}

export async function down(knex) {
  await knex.schema.withSchema("app_test")
    .dropTableIfExists("vehicle_prices");
}
