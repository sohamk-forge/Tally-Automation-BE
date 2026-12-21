import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { start, assertGuarded } from "./helpers.mjs";

let t, viewer;
before(async () => { t = await start(); viewer = await t.signUp("viewer", "support_viewer"); });
after(() => t.stop());

const get = (id) => t.call("GET", `/api/admin/clients/${id}`, { token: viewer.token });

test("only platform staff may read", () => assertGuarded(assert, t, `/api/admin/clients/${t.ids.sai}`));

test("header, licence, pages, add-ons and settings", async () => {
    const { data } = await get(t.ids.demo);
    assert.equal(data.header.name, "Demo Trading Co (demo)");
    assert.equal(data.licence, "inactive");
    assert.equal(data.plan, "Trial");
    assert.equal(data.limits.seats, 15);
    assert.equal(data.switches.readonly, false);
    const dashboard = data.pages.find((p) => p.pageKey === "dashboard");
    assert.deepEqual([dashboard.admin, dashboard.staff, dashboard.locked], [true, false, true]);
    assert.ok(data.addons.some((a) => a.featureKey === "bulk_purchase_reconciliation" && a.enabled));
    assert.deepEqual(data.audit.items, []);
});

test("unknown and archived companies are 404, a bad id is 400", async () => {
    assert.equal((await get(99999999)).code, 404);
    assert.equal((await get(t.ids.patel)).code, 404);
    assert.equal((await get("abc")).code, 400);
});

test("who am I", async () => {
    assert.equal((await t.call("GET", "/api/admin/me", { token: viewer.token })).data.role, "support_viewer");
});

test("a selected company in the request does not apply its page rules here", async () => {
    const response = await t.call("GET", "/api/admin/me", { token: viewer.token, headers: { "x-company-id": String(t.ids.sai) } });
    assert.equal(response.code, 200);
});
