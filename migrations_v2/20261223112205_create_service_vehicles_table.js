const SCHEMA = "app_test";

export async function up(knex) {

    // Create reusable service vehicle mapping
    await knex.schema
        .withSchema(SCHEMA)
        .createTable("service_vehicles", (table) => {

            table.increments("id").primary();

            table.integer("company_id").notNullable();
            table.integer("branch_id").notNullable();

            table.text("plate").notNullable();

            // Existing customer and model references
            table.integer("customer_id").nullable();
            table.integer("model_id").nullable();

            // For walk-in customers and unregistered models
            table.text("customer_name").nullable();
            table.text("vehicle_model_name").nullable();

            table.timestamp("created_at", {
                useTz: true
            })
                .notNullable()
                .defaultTo(knex.fn.now());

            table.timestamp("updated_at", {
                useTz: true
            })
                .notNullable()
                .defaultTo(knex.fn.now());

            // Validate company and branch
            table.foreign(
                ["company_id", "branch_id"],
                "service_vehicles_branch_fk"
            )
                .references(["company_id", "id"])
                .inTable(`${SCHEMA}.branches`);

            // Prevent cross-company customer mapping
            table.foreign(
                ["company_id", "customer_id"],
                "service_vehicles_customer_fk"
            )
                .references(["company_id", "id"])
                .inTable(`${SCHEMA}.customers`);

            // Prevent cross-company vehicle model mapping
            table.foreign(
                ["company_id", "model_id"],
                "service_vehicles_model_fk"
            )
                .references(["company_id", "id"])
                .inTable(`${SCHEMA}.vehicle_models`);

            // One registration mapping per company and branch
            table.unique(
                ["company_id", "branch_id", "plate"],
                "service_vehicles_plate_uq"
            );

            // Required for scoped job card foreign key
            table.unique(
                ["company_id", "branch_id", "id"],
                "service_vehicles_scope_id_uq"
            );
        });

    // Data integrity validations
    await knex.raw(`
        ALTER TABLE ${SCHEMA}.service_vehicles

        ADD CONSTRAINT service_vehicles_plate_check
        CHECK (plate ~ '^[A-Z0-9]{1,20}$'),

        ADD CONSTRAINT service_vehicles_customer_check
        CHECK (
            customer_id IS NOT NULL
            OR NULLIF(BTRIM(customer_name), '') IS NOT NULL
        ),

        ADD CONSTRAINT service_vehicles_model_check
        CHECK (
            model_id IS NOT NULL
            OR NULLIF(BTRIM(vehicle_model_name), '') IS NOT NULL
        )
    `);

    // Link job cards to registered service vehicles
    await knex.schema
        .withSchema(SCHEMA)
        .alterTable("job_cards", (table) => {

            table.integer("service_vehicle_id").nullable();

            // Store historical customer and model details
            table.integer("customer_id").nullable();
            table.integer("model_id").nullable();

            table.text("customer_name").nullable();
            table.text("vehicle_model_name").nullable();

            table.foreign(
                [
                    "company_id",
                    "branch_id",
                    "service_vehicle_id"
                ],
                "job_cards_service_vehicle_fk"
            )
                .references([
                    "company_id",
                    "branch_id",
                    "id"
                ])
                .inTable(`${SCHEMA}.service_vehicles`);

            table.foreign(
                ["company_id", "customer_id"],
                "job_cards_customer_fk"
            )
                .references(["company_id", "id"])
                .inTable(`${SCHEMA}.customers`);

            table.foreign(
                ["company_id", "model_id"],
                "job_cards_model_fk"
            )
                .references(["company_id", "id"])
                .inTable(`${SCHEMA}.vehicle_models`);

            table.index(
                [
                    "company_id",
                    "branch_id",
                    "service_vehicle_id"
                ],
                "job_cards_service_vehicle_idx"
            );
        });
}

export async function down(knex) {

    await knex.schema
        .withSchema(SCHEMA)
        .alterTable("job_cards", (table) => {

            table.dropForeign(
                [
                    "company_id",
                    "branch_id",
                    "service_vehicle_id"
                ],
                "job_cards_service_vehicle_fk"
            );

            table.dropForeign(
                ["company_id", "customer_id"],
                "job_cards_customer_fk"
            );

            table.dropForeign(
                ["company_id", "model_id"],
                "job_cards_model_fk"
            );

            table.dropIndex(
                [
                    "company_id",
                    "branch_id",
                    "service_vehicle_id"
                ],
                "job_cards_service_vehicle_idx"
            );
        });

    await knex.schema
        .withSchema(SCHEMA)
        .alterTable("job_cards", (table) => {

            table.dropColumns(
                "service_vehicle_id",
                "customer_id",
                "model_id",
                "customer_name",
                "vehicle_model_name"
            );
        });

    await knex.schema
        .withSchema(SCHEMA)
        .dropTable("service_vehicles");
}