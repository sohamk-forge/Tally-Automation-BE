/**
 * Storage for what the internal admin dashboard can change: plan, client status, limits, switches,
 * alert rules and "mark resolved" on a sync failure.
 */
export async function up(knex) {
    await knex.raw(`
        CREATE TABLE app_test.company_plans (
            company_id integer PRIMARY KEY REFERENCES app_test.companies(id) ON DELETE CASCADE,
            plan varchar(20) CHECK (plan IN ('Trial', 'Basic', 'Standard', 'Pro')),
            client_status varchar(20) CHECK (client_status IN ('Active', 'Trial', 'Suspended')),
            seat_limit integer CHECK (seat_limit >= 0),
            row_limit integer CHECK (row_limit >= 0),
            cooldown_minutes integer CHECK (cooldown_minutes >= 0),
            max_file_mb integer CHECK (max_file_mb >= 0),
            updated_by integer REFERENCES app_test.users(id) ON DELETE SET NULL,
            updated_at timestamptz NOT NULL DEFAULT now()
        )
    `);

    await knex.raw(`
        CREATE TABLE app_test.company_admin_settings (
            company_id integer PRIMARY KEY REFERENCES app_test.companies(id) ON DELETE CASCADE,
            switches jsonb NOT NULL DEFAULT '{}',
            alerts jsonb NOT NULL DEFAULT '{}',
            updated_by integer REFERENCES app_test.users(id) ON DELETE SET NULL,
            updated_at timestamptz NOT NULL DEFAULT now()
        )
    `);

    await knex.raw(`
        CREATE TABLE app_test.sync_failure_resolutions (
            id serial PRIMARY KEY,
            company_id integer NOT NULL REFERENCES app_test.companies(id) ON DELETE CASCADE,
            resolved_at timestamptz NOT NULL DEFAULT now(),
            resolved_by integer REFERENCES app_test.users(id) ON DELETE SET NULL,
            note text NOT NULL
        )
    `);

    await knex.raw(`
        CREATE INDEX idx_sync_failure_resolutions_company
        ON app_test.sync_failure_resolutions (company_id, resolved_at DESC)
    `);
}

export async function down(knex) {
    await knex.raw("DROP TABLE IF EXISTS app_test.sync_failure_resolutions");
    await knex.raw("DROP TABLE IF EXISTS app_test.company_admin_settings");
    await knex.raw("DROP TABLE IF EXISTS app_test.company_plans");
}
