/**
 * Adds indexes for platform admin dashboard APIs.
 * Supports latest manual sync lookup and pending connector jobs.
 */

export async function up(knex) {
    await knex.raw(`
        CREATE INDEX idx_admin_manual_sync_company_created
        ON app_test.job_logs (
            ((payload->>'companyId')::int),
            created_at DESC
        )
        WHERE job_type = 'manual_sync'
    `);

    await knex.raw(`
        CREATE INDEX idx_admin_connector_jobs_company_status_created
        ON app_test.connector_jobs (
            company_id,
            status,
            created_at
        )
    `);
}

export async function down(knex) {
    await knex.raw(`
        DROP INDEX IF EXISTS
        app_test.idx_admin_connector_jobs_company_status_created
    `);

    await knex.raw(`
        DROP INDEX IF EXISTS
        app_test.idx_admin_manual_sync_company_created
    `);
}