/**
 * Demo data for the internal admin dashboard: the five clients of the mockup, named "... (demo)".
 *
 *   npx knex seed:run --specific=admin_dashboard_demo.js
 *
 * Local database only. Running it again replaces the demo clients and leaves everything else alone.
 * The admin tests load this data and remove it again.
 */
import { SYNC_STEP_LABELS } from "../src/config/syncSteps.js";
import { LICENCE_INACTIVE_MESSAGE } from "../src/services/tallyLicence.service.js";

const S = "app_test";
const DEMO_EMAIL = "admin-demo.seed@example.test";
const HOUR = 60 * 60 * 1000;
const ago = (ms) => new Date(Date.now() - ms);

const NOT_CLAIMED = "Connector did not pick up the request - make sure the Connector app is running and paired, then sync again.";
const REFUSED = "connect ECONNREFUSED 127.0.0.1:9000";

const okSteps = () => SYNC_STEP_LABELS.map((step) => ({ step, status: "success", durationMs: 900 }));
// Tally refused: every step is tried and fails; the job is still stored as "completed".
const refusedSteps = () => SYNC_STEP_LABELS.map((step) => ({ step, status: "failed", durationMs: 40, error: REFUSED }));
const refusedMessage = `${SYNC_STEP_LABELS.length}/${SYNC_STEP_LABELS.length} steps failed: ${SYNC_STEP_LABELS[0]} (${REFUSED})`;

const good = (age) => ({ age, status: "completed", error: null, steps: okSteps() });
const refused = (age) => ({ age, status: "completed", error: refusedMessage, steps: refusedSteps() });
const failed = (age, error, steps) => ({ age, status: "failed", error, steps });

export const DEMO_CLIENTS = [
    { name: "Sai Computech (demo)", plan: "Standard", status: "Active", seats: 3, online: true, tally: true, licensed: true,
      syncs: [good(2 * HOUR), good(26 * HOUR)] },
    { name: "Komal Systems (demo)", plan: "Pro", status: "Active", seats: 8, online: true, tally: false, licensed: true, pending: 14,
      syncs: [refused(1 * HOUR), refused(7 * HOUR), good(6 * 24 * HOUR)] },
    { name: "Demo Trading Co (demo)", plan: "Trial", status: "Trial", seats: 1, online: true, tally: true, licensed: false,
      syncs: [failed(3 * HOUR, LICENCE_INACTIVE_MESSAGE, []), good(25 * HOUR)] },
    { name: "Mehta & Co (demo)", plan: "Basic", status: "Active", seats: 2, online: false, tally: null, licensed: null, pending: 3,
      syncs: [failed(2 * HOUR, NOT_CLAIMED, [{ step: SYNC_STEP_LABELS[0], status: "failed", error: NOT_CLAIMED }]), good(12 * 24 * HOUR)] },
    { name: "Patel Traders (demo)", plan: "Standard", status: "Suspended", seats: 4, online: false, tally: null, licensed: null,
      archived: true, syncs: [] }
];

const localOnly = () => {
    const host = process.env.DB_HOST || "127.0.0.1";
    if (!["localhost", "127.0.0.1"].includes(host)) {
        throw new Error(`Demo data is for a local database only (DB_HOST is ${host})`);
    }
};

async function removeDemoRows(db) {
    const users = await db(`${S}.users`).where("email", "like", "%.seed@example.test").pluck("id");
    const companies = await db(`${S}.companies`).whereIn("name", DEMO_CLIENTS.map((c) => c.name)).pluck("id");
    await db(`${S}.audit_logs`).where("entity", "company").whereIn("entity_id", companies).del();
    await db(`${S}.job_logs`).whereIn("user_id", users).orWhereIn("company_id", companies).del();
    await db(`${S}.connector_jobs`).whereIn("user_id", users).del();
    await db(`${S}.companies`).whereIn("id", companies).del();
    await db(`${S}.users`).whereIn("id", users).del();
}

export async function unseed(knex) {
    localOnly();
    await knex.transaction(removeDemoRows);
}

export async function seed(knex) {
    localOnly();

    await knex.transaction(async (db) => {
        await removeDemoRows(db);

        const [owner] = await db(`${S}.users`).insert({ email: DEMO_EMAIL, role: "user" }).returning("id");

        for (const [index, client] of DEMO_CLIENTS.entries()) {
            const [{ id }] = await db(`${S}.companies`)
                .insert({ name: client.name, archived_at: client.archived ? new Date() : null })
                .returning("id");

            await db(`${S}.company_plans`).insert({ company_id: id, plan: client.plan, client_status: client.status, seat_limit: 15 });

            for (let seat = 0; seat < client.seats; seat += 1) {
                const [user] = await db(`${S}.users`)
                    .insert({ email: `demo${index}-${seat}.seed@example.test`, role: "user" })
                    .returning("id");
                await db(`${S}.company_members`).insert({ user_id: user.id, company_id: id, role: seat ? "staff" : "admin" });
            }

            await db(`${S}.connector_api_keys`).insert({
                user_id: owner.id,
                company_id: id,
                machine_id: `demo-machine-${index}`,
                key_hash: `demo-seed-key-${index}`,
                // "Online" means seen in the last few seconds; a date ahead keeps the demo client online.
                last_seen_at: client.online ? ago(-7 * 24 * HOUR) : ago(12 * 24 * HOUR),
                tally_connected: client.tally,
                tally_licensed: client.licensed
            });

            for (const sync of [...client.syncs].reverse()) {
                await db(`${S}.job_logs`).insert({
                    job_type: "manual_sync",
                    status: sync.status,
                    user_id: owner.id,
                    company_id: id,
                    payload: { companyId: id, company: client.name },
                    error_message: sync.error,
                    raw_response: JSON.stringify(sync.steps),
                    created_at: ago(sync.age),
                    started_at: ago(sync.age),
                    completed_at: ago(sync.age - 70 * 1000)
                });
            }

            for (let job = 0; job < (client.pending ?? 0); job += 1) {
                await db(`${S}.connector_jobs`).insert({
                    user_id: owner.id, company_id: id, status: "pending", job_type: "sales_push",
                    // The app fails a job nobody claims within 10 minutes; a date ahead keeps the demo ones waiting.
                    created_at: ago(-7 * 24 * HOUR)
                });
            }
        }
    });
}
