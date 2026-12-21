import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { start, pool, assertGuarded } from "./helpers.mjs";

let t, viewer;
before(async () => { t = await start(); viewer = await t.signUp("viewer", "support_viewer"); });
after(() => t.stop());

const list = async (query = "") => (await t.call("GET", `/api/admin/clients?limit=100${query}`, { token: viewer.token })).data;
const byId = (data, id) => data.items.find((item) => item.id === id);

test("only platform staff may read", () => assertGuarded(assert, t, "/api/admin/clients"));

test("health, connector and Tally per client", async () => {
    const data = await list();
    const [sai, komal, mehta] = ["sai", "komal", "mehta"].map((key) => byId(data, t.ids[key]));
    assert.equal(sai.health, "ok");
    assert.deepEqual([komal.health, komal.connector, komal.tally, komal.pendingJobs, komal.seatsUsed], ["warn", "online", "not_reachable", 14, 8]);
    // Offline: what it last said about Tally is not repeated.
    assert.deepEqual([mehta.health, mehta.connector, mehta.tally], ["bad", "offline", "unknown"]);
    assert.equal(byId(data, t.ids.patel), undefined, "archived is hidden by default");
});

test("filters", async () => {
    const issues = await list("&issues=true");
    assert.ok(byId(issues, t.ids.komal) && !byId(issues, t.ids.sai));
    assert.deepEqual((await list("&q=komal%20sys")).items.map((i) => i.id), [t.ids.komal]);
    assert.ok(byId(await list("&status=archived"), t.ids.patel));
    assert.ok((await list("&plan_status=Trial")).items.every((i) => i.clientStatus === "Trial"));
    assert.ok(byId(await list("&plan_status=Trial"), t.ids.demo));
    assert.equal((await t.call("GET", "/api/admin/clients?limit=500", { token: viewer.token })).code, 400);
});

test("a sync with failed steps is a warning even though it is stored as completed", async () => {
    // Tally heartbeat fine, so only the sync result can turn this client amber.
    await pool.query("UPDATE app_test.connector_api_keys SET tally_connected = TRUE WHERE company_id = $1", [t.ids.komal]);
    assert.equal(byId(await list(), t.ids.komal).health, "warn");
});

test("an expired connector key is not online", async () => {
    await pool.query("UPDATE app_test.connector_api_keys SET expires_at = now() - interval '1 day' WHERE company_id = $1", [t.ids.sai]);
    assert.equal(byId(await list(), t.ids.sai).connector, "offline");
});

test("last sync falls back to sync_state", async () => {
    await pool.query("DELETE FROM app_test.job_logs WHERE company_id = $1", [t.ids.sai]);
    await pool.query("INSERT INTO app_test.sync_state (company_id, last_synced_at) VALUES ($1, '2026-01-02T03:04:05Z')", [t.ids.sai]);
    assert.equal(byId(await list(), t.ids.sai).lastSyncAt, "2026-01-02T03:04:05.000Z");
    await pool.query("DELETE FROM app_test.sync_state WHERE company_id = $1", [t.ids.sai]);
});
