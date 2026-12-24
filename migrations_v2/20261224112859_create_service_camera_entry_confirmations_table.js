const SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(SCHEMA)
        .createTable(
            "service_camera_entry_confirmations",
            (table) => {

                table.increments("id").primary();

                table.integer("company_id")
                    .notNullable();

                table.integer("branch_id")
                    .notNullable();

                // Local camera mapping reference
                table.integer("camera_config_id")
                    .notNullable()
                    .references("id")
                    .inTable(`${SCHEMA}.service_cameras`)
                    .onDelete("RESTRICT");

                // Remote number_plate_detections.id
                table.bigInteger("detection_id")
                    .notNullable();

                // Vehicle registration number
                table.text("plate_number")
                    .notNullable();

                // Generated service job card
                table.integer("job_id")
                    .notNullable();

                // User confirming the vehicle entry
                table.integer("confirmed_by")
                    .notNullable()
                    .references("id")
                    .inTable(`${SCHEMA}.users`)
                    .onDelete("RESTRICT");

                table.timestamp("detected_at", {
                    useTz: true
                })
                    .notNullable();

                table.timestamp("confirmed_at", {
                    useTz: true
                })
                    .notNullable()
                    .defaultTo(knex.fn.now());

                // Validate company and branch
                table.foreign([
                    "company_id",
                    "branch_id"
                ])
                    .references([
                        "company_id",
                        "id"
                    ])
                    .inTable(`${SCHEMA}.branches`)
                    .onDelete("RESTRICT");

                // Validate job belongs to company
                table.foreign([
                    "company_id",
                    "job_id"
                ])
                    .references([
                        "company_id",
                        "id"
                    ])
                    .inTable(`${SCHEMA}.job_cards`)
                    .onDelete("RESTRICT");

                // One remote detection can only
                // create one service job
                table.unique(["detection_id"]);

                table.unique(["job_id"]);

                table.index([
                    "company_id",
                    "branch_id",
                    "confirmed_at"
                ]);
            }
        );

    await knex.raw(`
        ALTER TABLE
            ${SCHEMA}.service_camera_entry_confirmations

        ADD CONSTRAINT
            service_camera_entry_detection_id_check

        CHECK (detection_id > 0)
    `);
}

export async function down(knex) {

    await knex.schema
        .withSchema(SCHEMA)
        .dropTableIfExists(
            "service_camera_entry_confirmations"
        );
}