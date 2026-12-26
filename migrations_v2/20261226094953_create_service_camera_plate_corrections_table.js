const SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(SCHEMA)
        .createTable("service_camera_plate_corrections", (table) => {

            table.increments("id").primary();

            table.integer("company_id")
                .notNullable();

            table.integer("branch_id")
                .notNullable();

            table.integer("camera_config_id")
                .notNullable()
                .references("id")
                .inTable(`${SCHEMA}.service_cameras`)
                .onDelete("RESTRICT");

            // Detection ID from remote camera database
            table.bigInteger("detection_id")
                .notNullable();

            // Preserve the original detected number
            table.text("original_plate")
                .nullable();

            // Admin corrected number
            table.text("corrected_plate")
                .notNullable();

            table.integer("corrected_by")
                .notNullable()
                .references("id")
                .inTable(`${SCHEMA}.users`)
                .onDelete("RESTRICT");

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

            // One correction record per remote detection
            table.unique(["detection_id"]);

            // Validate company and branch relationship
            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${SCHEMA}.branches`)
                .onDelete("RESTRICT");

            table.index([
                "company_id",
                "branch_id",
                "updated_at"
            ]);
        });

    await knex.raw(`
        ALTER TABLE ${SCHEMA}.service_camera_plate_corrections

        ADD CONSTRAINT service_camera_correction_detection_check
        CHECK (detection_id > 0),

        ADD CONSTRAINT service_camera_corrected_plate_check
        CHECK (TRIM(corrected_plate) <> '')
    `);
}

export async function down(knex) {

    await knex.schema
        .withSchema(SCHEMA)
        .dropTableIfExists("service_camera_plate_corrections");
}