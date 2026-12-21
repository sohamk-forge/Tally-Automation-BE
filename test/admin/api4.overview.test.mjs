import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { start, assertGuarded } from "./helpers.mjs";
import { buildSyncOverview } from "../../src/modules/admin/admin.sync.overview.js";

let t, viewer;
before(async () => { t = await start(); viewer = await t.signUp("viewer", "support_viewer"); });
after(() => t.stop());

const overview = async (query = "") => (await t.call("GET", `/api/admin/sync-health${query}`, { token: viewer.token })).data;
const demo = (data) => data.clients.filter((c) => Object.values(t.ids).includes(c.id)).map((c) => c.id).sort((a, b) => a - b);
const sorted = (...ids) => ids.sort((a, b) => a - b);

test("only platform staff may read", () => assertGuarded(assert, t, "/api/admin/sync-health"));

test("lists every failing client with its cause", async () => {
    const data = await overview();
    assert.deepEqual(demo(data), sorted(t.ids.komal, t.ids.demo, t.ids.mehta));
    const komal = data.clients.find((c) => c.id === t.ids.komal);
    assert.deepEqual([komal.cause, komal.failures, komal.stuckJobs], ["tally", 2, 14]);
    assert.equal(data.summary.failingClients, data.clients.length);
});

test("top cause is the one behind most failed syncs", () => {
    const client = (cause, failures) => ({ cause, failures });
    const overview = { totalClients: 3, clients: [client("conn", 1), client("lic", 1), client("tally", 3)] };
    assert.equal(buildSyncOverview(overview).summary.topCause, "tally");
});

test("cause filter keeps the summary whole", async () => {
    const all = await overview("?range=7d");
    const lic = await overview("?range=7d&cause=lic");
    assert.deepEqual(demo(lic), [t.ids.demo]);
    assert.deepEqual(lic.summary, all.summary);
});

test("summary only, and bad input", async () => {
    assert.deepEqual(Object.keys(await overview("?summaryOnly=true")), ["summary"]);
    assert.equal((await t.call("GET", "/api/admin/sync-health?range=1y", { token: viewer.token })).code, 400);
});
