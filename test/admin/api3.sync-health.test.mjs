import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { start, assertGuarded } from "./helpers.mjs";
import { classifyCause, parseSteps, SYNC_STEPS } from "../../src/modules/admin/admin.sync.helpers.js";

let t, viewer;
before(async () => { t = await start(); viewer = await t.signUp("viewer", "support_viewer"); });
after(() => t.stop());

const health = async (id) => (await t.call("GET", `/api/admin/clients/${id}/sync-health`, { token: viewer.token })).data;

test("only platform staff may read", () => assertGuarded(assert, t, `/api/admin/clients/${t.ids.sai}/sync-health`));

test("cause of the messages the app really writes", () => {
    const cases = {
        "TallyPrime licence is not active (Educational mode). Activate the licence on the Tally computer, then sync again.": "lic",
        "Connector did not pick up the request - make sure the Connector app is running and paired, then sync again.": "conn",
        "15/15 steps failed: COMPANY DETAILS (connect ECONNREFUSED 127.0.0.1:9000)": "tally",
        "Sync timed out after 600s - is the Connector running?": "time",
        "Sync interrupted / worker restarted mid-run": "time",
        "1/14 steps failed: VOUCHERS (11 of 11 records failed to save)": "data"
    };
    for (const [message, cause] of Object.entries(cases)) assert.equal(classifyCause(message), cause, message);
    assert.equal(classifyCause(null), null);
});

test("steps that never ran are 'skip'", () => {
    const steps = parseSteps([{ step: SYNC_STEPS[0], status: "success" }, { step: SYNC_STEPS[1], status: "failed" }]);
    assert.deepEqual(steps.slice(0, 3).map((s) => s.status), ["ok", "fail", "skip"]);
    assert.equal(steps.length, SYNC_STEPS.length);
    assert.ok(parseSteps("not json").every((s) => s.status === "skip"));
});

test("Tally refused: open failure, stuck jobs, cooldown", async () => {
    const data = await health(t.ids.komal);
    assert.equal(data.recentSyncs[0].cause, "tally");
    assert.equal(data.recentSyncs[0].result, "failed");
    assert.equal(data.openFailure.failureCount, 2);
    assert.equal(data.openFailure.cause, "tally");
    assert.ok(data.openFailure.lastGoodAt);
    assert.equal(data.stuckJobs.count, 14);
    assert.ok(!("xml" in data.recentSyncs[0]) && !("raw_response" in data.recentSyncs[0]));
});

test("connector not claiming: the other steps are skipped", async () => {
    const [latest] = (await health(t.ids.mehta)).recentSyncs;
    assert.equal(latest.cause, "conn");
    assert.equal(latest.steps[0].status, "fail");
    assert.ok(latest.steps.slice(1).every((s) => s.status === "skip"));
});

test("a sync refused for the licence starts no cooldown", async () => {
    const data = await health(t.ids.demo);
    // Counts from the good sync 25 hours ago, not the refused one 3 hours ago.
    assert.ok(Date.now() - new Date(data.cooldownEndsAt) > 20 * 60 * 60 * 1000);
});

test("healthy client", async () => {
    const data = await health(t.ids.sai);
    assert.equal(data.openFailure, null);
    assert.equal(data.recentSyncs[0].result, "ok");
});
