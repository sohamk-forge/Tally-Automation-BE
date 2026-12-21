import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { start, pool } from "./helpers.mjs";

let t, admin, viewer;
before(async () => {
    t = await start();
    admin = await t.signUp("admin", "platform_admin");
    viewer = await t.signUp("viewer", "support_viewer");
});
after(() => t.stop());

const save = (body, who = admin, id = t.ids.sai) => t.call("PUT", `/api/admin/clients/${id}/config`, { token: who.token, body });
const client = async (id = t.ids.sai) => (await t.call("GET", `/api/admin/clients/${id}`, { token: admin.token })).data;

test("viewers and strangers cannot write", async () => {
    assert.equal((await save({ reason: "x", plan: "Pro" }, viewer)).code, 403);
    assert.equal((await save({ reason: "x", plan: "Pro" }, {})).code, 401);
    assert.equal((await t.call("POST", `/api/admin/clients/${t.ids.komal}/sync-failures/resolve`, { token: viewer.token, body: { note: "x" } })).code, 403);
});

test("a reason is required and unknown fields are refused", async () => {
    for (const body of [
        { plan: "Pro" }, { reason: "  " }, { reason: "x", plan: "Gold" }, { reason: "x", switches: { nope: true } },
        { reason: "x", pages: { admin: { gst_recon: false } } }, { reason: "x", pages: { staff: { dashboard: true } } },
        { reason: "x", addons: { bulk_purchase_reconciliation: false } }
    ]) assert.equal((await save(body)).code, 400, JSON.stringify(body));
    assert.equal((await save({ reason: "x", plan: "Pro" }, admin, t.ids.patel)).code, 404);
});

test("saves what changed, records who and why, and can be undone", async () => {
    const body = {
        reason: "Upgrade, ticket 12", plan: "Pro", clientStatus: "Active", limits: { seats: 20 },
        switches: { readonly: true, pushes: true }, alerts: { chat: true },
        pages: { staff: { banking: false } }, addons: { ims_matching: true }
    };
    const { data } = await save(body);
    assert.deepEqual(data.changes.map((c) => c.key).sort(), ["a:ims_matching", "al:chat", "l:seats", "p:banking:staff", "plan", "s:readonly"]);

    let now = await client();
    assert.deepEqual([now.plan, now.limits.seats, now.switches.readonly, now.alerts.chat], ["Pro", 20, true, true]);
    assert.equal(now.pages.find((p) => p.pageKey === "banking").staff, false);
    assert.equal(now.addons.find((a) => a.featureKey === "ims_matching").enabled, true);
    const [entry] = now.audit.items;
    assert.equal(entry.userName, "Qa admin");
    assert.equal(entry.metadata.reason, "Upgrade, ticket 12");

    assert.deepEqual((await save(body)).data.changes, [], "saving the same again changes nothing");
    assert.equal((await client()).audit.items.length, 1);

    await save({ reason: "Undo", plan: "Standard", switches: { readonly: false }, pages: { staff: { banking: true } } });
    now = await client();
    assert.deepEqual([now.plan, now.switches.readonly], ["Standard", false]);
    assert.equal(now.pages.find((p) => p.pageKey === "banking").staff, true);
    assert.equal(now.audit.items.length, 2);
});

test("mark resolved hides the failure until it fails again", async () => {
    const id = t.ids.komal;
    const resolve = () => t.call("POST", `/api/admin/clients/${id}/sync-failures/resolve`, { token: admin.token, body: { note: "Tally reopened" } });
    const failing = async () => (await t.call("GET", "/api/admin/sync-health", { token: admin.token })).data.clients.some((c) => c.id === id);
    const open = async () => (await t.call("GET", `/api/admin/clients/${id}/sync-health`, { token: admin.token })).data.openFailure;

    assert.equal((await resolve()).code, 200);
    assert.equal(await open(), null);
    assert.equal(await failing(), false);
    assert.equal((await resolve()).code, 409);
    assert.equal((await client(id)).audit.items[0].action, "admin_sync_resolved");

    await pool.query(`
        INSERT INTO app_test.job_logs (job_type, status, payload, company_id, error_message)
        VALUES ('manual_sync', 'failed', $1, $2, 'connect ECONNREFUSED 127.0.0.1:9000')
    `, [{ companyId: id }, id]);
    assert.equal((await open()).failureCount, 1);
    assert.equal(await failing(), true);
});
