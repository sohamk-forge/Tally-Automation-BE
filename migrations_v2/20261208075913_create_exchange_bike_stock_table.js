const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("exchange_bike_stock", (table) => {

            table.increments("id");

            table.integer("company_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.companies`);

            table.integer("branch_id")
                .notNullable();

            table.integer("booking_id")
                .notNullable();

            table.integer("broker_id")
                .notNullable();

            table.text("bike_name")
                .notNullable();

            table.text("registration_no")
                .notNullable();

            table.decimal("purchase_amount", 14, 2)
                .notNullable();

            table.timestamp("received_at", {
                useTz: true
            })
                .notNullable()
                .defaultTo(knex.fn.now());

            table.text("stock_status")
                .notNullable()
                .defaultTo("available");

            table.text("remarks")
                .nullable();

            table.integer("created_by")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamps(true, true);

            // Company and branch relationship
            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.branches`);

            // Booking relationship
            table.foreign(["company_id", "booking_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.bookings`);

            // Broker relationship
            table.foreign(["company_id", "broker_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.brokers`);

            table.unique(["company_id", "id"]);

            // Prevent duplicate booking stock entry
            table.unique(["company_id", "booking_id"]);

            table.index([
                "company_id",
                "branch_id",
                "stock_status"
            ]);
        });

    // Validate stock status
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.exchange_bike_stock
        ADD CONSTRAINT exchange_bike_stock_status_check
        CHECK (
            stock_status IN (
                'available',
                'sold',
                'dispatched'
            )
        )
    `);

    // Validate purchase amount
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.exchange_bike_stock
        ADD CONSTRAINT exchange_bike_purchase_amount_check
        CHECK (purchase_amount > 0)
    `);

    // Prevent empty registration and bike name
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.exchange_bike_stock
        ADD CONSTRAINT exchange_bike_details_check
        CHECK (
            TRIM(bike_name) <> ''
            AND REGEXP_REPLACE(
                registration_no,
                '[^A-Za-z0-9]',
                '',
                'g'
            ) <> ''
        )
    `);

    // Prevent duplicate active physical bike
    await knex.raw(`
        CREATE UNIQUE INDEX exchange_bike_active_reg_uq

        ON ${DB_SCHEMA}.exchange_bike_stock (
            company_id,
            UPPER(
                REGEXP_REPLACE(
                    registration_no,
                    '[^A-Za-z0-9]',
                    '',
                    'g'
                )
            )
        )

        WHERE stock_status IN ('available', 'sold')
    `);
}

export async function down(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("exchange_bike_stock");
}