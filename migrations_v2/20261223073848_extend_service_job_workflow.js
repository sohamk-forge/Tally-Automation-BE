const DB_SCHEMA = "app_test";

const OLD_STATUSES = [
    "WAITING_ADVISOR",
    "INSPECTION",
    "ON_BAY",
    "READY_FOR_DELIVERY",
    "COMPLETED"
];

const NEW_STATUSES = [
    "WAITING_ADVISOR",
    "INSPECTION",
    "QUOTE_SENT",
    "APPROVED",
    "ON_BAY",
    "WAITING_PAYMENT",
    "READY_FOR_DELIVERY",
    "COMPLETED"
];

async function updateStatusConstraints(knex, statuses) {

    const allowedStatuses = statuses
        .map(status => `'${status}'`)
        .join(", ");

    // Update job cards status constraint
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.job_cards

        DROP CONSTRAINT job_cards_status_check,

        ADD CONSTRAINT job_cards_status_check
        CHECK (status IN (${allowedStatuses}))
    `);

    // Update previous and new event status constraints
    await knex.raw(`
        ALTER TABLE ${DB_SCHEMA}.job_events

        DROP CONSTRAINT job_events_from_status_check,

        DROP CONSTRAINT job_events_to_status_check,

        ADD CONSTRAINT job_events_from_status_check

        CHECK (
            from_status IS NULL
            OR from_status IN (${allowedStatuses})
        ),

        ADD CONSTRAINT job_events_to_status_check

        CHECK (
            to_status IN (${allowedStatuses})
        )
    `);
}

export async function up(knex) {

    await updateStatusConstraints(knex, NEW_STATUSES);

}

export async function down(knex) {

    await updateStatusConstraints(knex, OLD_STATUSES);

}