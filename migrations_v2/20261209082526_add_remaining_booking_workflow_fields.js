
const DB_SCHEMA = "app_test";

export async function up(knex) {

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            // Finance DO details
            table.text("do_number").nullable();

            table.timestamp("do_received_at", {
                useTz: true
            }).nullable();

            table.integer("do_received_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);


            // Allocation and payment deadline
            table.timestamp("payment_due_at", {
                useTz: true
            }).nullable();

            table.text("allocation_status")
                .notNullable()
                .defaultTo("pending");


            // Vehicle release and reallocation
            table.timestamp("allocation_released_at", {
                useTz: true
            }).nullable();

            table.integer("allocation_released_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.text("allocation_release_reason")
                .nullable();


            // Handover scheduling
            table.timestamp("handover_scheduled_at", {
                useTz: true
            }).nullable();

            table.integer("handover_scheduled_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);

            table.text("handover_remarks").nullable();


            // Final allocation approval
            table.timestamp("allocation_approved_at", {
                useTz: true
            }).nullable();

            table.integer("allocation_approved_by")
                .nullable()
                .references("id")
                .inTable(`${DB_SCHEMA}.users`);
        });


    // Preserve allocation status of existing bookings.
    // allocated_at and delivered_at are created by the later 20261209140000, so on a
    // database that runs in order there is nothing to carry over: every row is 'pending'.
    const hasAllocatedAt = await knex.schema.withSchema(DB_SCHEMA).hasColumn("bookings", "allocated_at");
    const hasDeliveredAt = await knex.schema.withSchema(DB_SCHEMA).hasColumn("bookings", "delivered_at");

    if (hasAllocatedAt && hasDeliveredAt) {
        await knex.raw(`
            UPDATE ${DB_SCHEMA}.bookings
            SET allocation_status = CASE
                WHEN delivered_at IS NOT NULL THEN 'delivered'
                WHEN allocated_at IS NOT NULL THEN 'allocated'
                ELSE 'pending'
            END
        `);
    }


    // Allowed allocation statuses
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.bookings
        ADD CONSTRAINT bookings_allocation_status_check
        CHECK (
            allocation_status IN (
                'pending',
                'allocated',
                'expired',
                'released',
                'approved',
                'delivered'
            )
        )
    `);


    // Index for overdue payment lookup
    await knex.raw(`
        CREATE INDEX bookings_payment_due_idx
        ON ${DB_SCHEMA}.bookings (
            company_id,
            branch_id,
            payment_due_at
        )
        WHERE payment_due_at IS NOT NULL
        AND allocation_status = 'allocated'
    `);


    // Index for regular booking allocation queue
    await knex.raw(`
        CREATE INDEX bookings_regular_allocation_idx
        ON ${DB_SCHEMA}.bookings (
            company_id,
            branch_id,
            model_id,
            colour,
            created_at,
            id
        )
        WHERE allocation_status IN ('pending', 'released')
    `);
}


export async function down(knex) {

    await knex.raw(`
        DROP INDEX IF EXISTS
        ${DB_SCHEMA}.bookings_regular_allocation_idx
    `);

    await knex.raw(`
        DROP INDEX IF EXISTS
        ${DB_SCHEMA}.bookings_payment_due_idx
    `);

    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.bookings
        DROP CONSTRAINT IF EXISTS
        bookings_allocation_status_check
    `);

    await knex.schema
        .withSchema(DB_SCHEMA)
        .alterTable("bookings", (table) => {

            table.dropColumns(
                "do_number",
                "do_received_at",
                "do_received_by",
                "payment_due_at",
                "allocation_status",
                "allocation_released_at",
                "allocation_released_by",
                "allocation_release_reason",
                "handover_scheduled_at",
                "handover_scheduled_by",
                "handover_remarks",
                "allocation_approved_at",
                "allocation_approved_by"
            );
        });
}
