const SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(SCHEMA)
        .createTable("service_cameras", (table) => {

            table.increments("id").primary();

            table.integer("company_id").notNullable();

            table.integer("branch_id").notNullable();

            table.text("camera_id").notNullable();

            table.text("camera_name").notNullable();

            table.text("direction")
                .notNullable()
                .defaultTo("unknown");

            table.boolean("is_active")
                .notNullable()
                .defaultTo(true);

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

            table.unique(["camera_id"]);

            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${SCHEMA}.branches`)
                .onDelete("RESTRICT");

            table.index([
                "company_id",
                "branch_id",
                "is_active"
            ]);
        });

    await knex.raw(`
        ALTER TABLE ${SCHEMA}.service_cameras
        ADD CONSTRAINT service_cameras_direction_check
        CHECK (
            direction IN (
                'entry',
                'exit',
                'both',
                'unknown'
            )
        )
    `);
}

export async function down(knex) {

    await knex.schema
        .withSchema(SCHEMA)
        .dropTableIfExists("service_cameras");
}