const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .createTable("vehicle_gate_passes", (table) => {

            table.increments("id");

            table.integer("company_id")
                .notNullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.companies`);

            table.integer("branch_id").notNullable();

            table.foreign(["company_id", "branch_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.branches`);

            table.integer("booking_id").notNullable();

            table.foreign(["company_id", "booking_id"])
                .references(["company_id", "id"])
                .inTable(`${DB_SCHEMA}.bookings`);

            table.integer("customer_id").notNullable();

            // pending: waiting for the accountant. issued: number assigned.
            table.text("status").notNullable().defaultTo("pending");

            // GP-<branch code>-<financial year>-<sequence>, set when issued
            table.text("gate_pass_no").nullable();

            table.timestamp("issued_at", { useTz: true }).nullable();

            table.integer("issued_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            // Printed details, copied when the pass is issued
            table.text("customer_name").nullable();
            table.text("customer_address").nullable();
            table.text("customer_mobile").nullable();
            table.text("chassis_no").nullable();
            table.text("vehicle_model").nullable();

            // What created the pass, e.g. owner_approval
            table.text("source").notNullable();

            table.integer("created_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.timestamp("created_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            table.timestamp("updated_at", { useTz: true })
                .notNullable()
                .defaultTo(knex.fn.now());

            table.unique(
                ["company_id", "booking_id"],
                "vehicle_gate_passes_booking_uq"
            );

            table.unique(
                ["company_id", "gate_pass_no"],
                "vehicle_gate_passes_no_uq"
            );

            table.check(
                "status IN ('pending', 'issued')",
                [],
                "vehicle_gate_passes_status_check"
            );

            table.check(
                "(status = 'issued') = (gate_pass_no IS NOT NULL)",
                [],
                "vehicle_gate_passes_issued_check"
            );
        });

    await knex.raw(`
        CREATE INDEX vehicle_gate_passes_status_idx
        ON ${DB_SCHEMA}.vehicle_gate_passes (company_id, branch_id, status)
    `);

    // Gate pass numbers use their own sequence per branch and financial year
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.number_sequences
        DROP CONSTRAINT number_sequences_kind_check
    `);

    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.number_sequences
        ADD CONSTRAINT number_sequences_kind_check
        CHECK (kind IN ('customer', 'receipt', 'gate_pass'))
    `);
}

export async function down(knex) {

    await knex.raw(`
        DELETE FROM ${DB_SCHEMA}.number_sequences WHERE kind = 'gate_pass'
    `);

    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.number_sequences
        DROP CONSTRAINT number_sequences_kind_check
    `);

    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.number_sequences
        ADD CONSTRAINT number_sequences_kind_check
        CHECK (kind IN ('customer', 'receipt'))
    `);

    await knex.schema
        .withSchema(DB_SCHEMA)
        .dropTableIfExists("vehicle_gate_passes");
}
