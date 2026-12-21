/**
 * Times APIs 1, 3 and 4 with 500 companies and 6 months of sync logs.
 * Everything is inserted inside one transaction and rolled back.   node test/admin/query-timing.mjs
 */
import "dotenv/config";

if (!["localhost", "127.0.0.1"].includes(process.env.DB_HOST || "127.0.0.1")) throw new Error("Local database only");
const say = console.log.bind(console);
console.log = () => {};

const { default: pool } = await import("../../src/db/index.js");
const { getClients } = await import("../../src/modules/admin/admin.repository.js");
const { getRecentSyncs, getOpenFailure } = await import("../../src/modules/admin/admin.sync.js");
const { getSyncOverviewRows } = await import("../../src/modules/admin/admin.sync.overview.js");

const real = pool.query.bind(pool);
const db = await pool.connect();
try {
    await db.query("BEGIN");
    await db.query(`
        INSERT INTO app_test.companies (name)
        SELECT 'Load test ' || lpad(n::text, 4, '0') FROM generate_series(1, 500) n
    `);
    // Two syncs a day each for 180 days; every tenth company has been failing for the last week.
    await db.query(`
        INSERT INTO app_test.job_logs (job_type, status, payload, company_id, error_message, raw_response, created_at)
        SELECT 'manual_sync', 'completed', jsonb_build_object('companyId', c.id), c.id,
               CASE WHEN c.id % 10 = 0 AND s.n < 14 THEN '1/15 steps failed: VOUCHERS (connect ECONNREFUSED)' END,
               (SELECT jsonb_agg(jsonb_build_object('step', 'STEP ' || i, 'status', 'success', 'durationMs', 900)) FROM generate_series(1, 15) i),
               now() - (s.n * interval '12 hours')
        FROM app_test.companies c CROSS JOIN generate_series(0, 359) s(n)
        WHERE c.name LIKE 'Load test %'
    `);
    await db.query("ANALYZE app_test.job_logs");
    await db.query("ANALYZE app_test.companies");
    const { rows: [{ count }] } = await db.query("SELECT count(*) FROM app_test.job_logs");
    say(`job_logs rows: ${count}`);

    pool.query = (...args) => db.query(...args);
    const time = async (label, work) => {
        await work();
        const started = performance.now();
        await work();
        say(`${label}: ${Math.round(performance.now() - started)} ms`);
    };
    const { rows: [{ id }] } = await db.query("SELECT id FROM app_test.companies WHERE name = 'Load test 0010'");

    await time("API 1, 50 clients      (target 300 ms)", () => getClients({ limit: 50 }));
    await time("API 1, issues only", () => getClients({ issues: true }));
    await time("API 3, one client", () => Promise.all([getRecentSyncs(id, 10), getOpenFailure(id)]));
    await time("API 4, last 24 hours   (target 500 ms)", () => getSyncOverviewRows("24h"));
    await time("API 4, last 7 days     (target 500 ms)", () => getSyncOverviewRows("7d"));
} finally {
    pool.query = real;
    await db.query("ROLLBACK");
    await db.query("ANALYZE app_test.job_logs");
    await db.query("ANALYZE app_test.companies");
    db.release();
    await pool.end();
}
process.exit(0);
