const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("exchange_bike_resales", (table) => {

            table.increments("id");

            table.integer("company_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.companies`);

            table.integer("branch_id")
                .notNullable();

            table.integer("exchange_stock_id")
                .notNullable();

            table.integer("broker_id")
                .notNullable();

            table.decimal("resale_amount", 14, 2)
                .notNullable();

            table.date("resale_date")
                .notNullable();

            table.integer("challan_id")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.challans`);

            table.text("resale_status")
                .notNullable()
                .defaultTo("sold");

            table.text("remarks")
                .nullable();

            table.integer("created_by")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamps(true, true);

            // Branch relationship
            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.branches`);

            // Exchange stock relationship
            table.foreign([
                "company_id",
                "exchange_stock_id"
            ])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.exchange_bike_stock`);

            // Broker relationship
            table.foreign(["company_id", "broker_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.brokers`);

            // Prevent multiple resale transactions
            table.unique([
                "company_id",
                "exchange_stock_id"
            ]);

            // Prevent reuse of the same challan
            table.unique(["challan_id"]);

            table.index([
                "company_id",
                "branch_id",
                "resale_status"
            ]);
        });

    // Validate resale amount
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.exchange_bike_resales
        ADD CONSTRAINT exchange_bike_resale_amount_check
        CHECK (resale_amount > 0)
    `);

    // Validate resale status
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.exchange_bike_resales
        ADD CONSTRAINT exchange_bike_resale_status_check
        CHECK (
            resale_status IN (
                'sold',
                'challan_generated',
                'dispatched'
            )
        )
    `);

    // Challan required before dispatch
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.exchange_bike_resales
        ADD CONSTRAINT exchange_bike_resale_challan_check
        CHECK (
            (
                resale_status = 'sold'
                AND challan_id IS NULL
            )
            OR
            (
                resale_status IN (
                    'challan_generated',
                    'dispatched'
                )
                AND challan_id IS NOT NULL
            )
        )
    `);
}

export async function down(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("exchange_bike_resales");
}