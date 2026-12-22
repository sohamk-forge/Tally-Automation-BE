import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as delivery from "../../src/services/deliveryRequired.service.js";

const now = Date.parse("2026-12-22T00:00:00Z");
const requested = "2099-12-23T12:00:00+05:30";
const expected = "2099-12-23T06:30:00.000Z";
const scheduled = "2099-12-23T10:30:00+05:30";
const booking = {
    id: 14, company_id: 6, branch_id: 7,
    stage: "handover_scheduled", allocation_status: "allocated",
    handover_scheduled_at: scheduled, allocated_at: "2026-12-22T10:00:00Z",
    chassis_no: "QA-CH-014", payment_type: "cash",
    delivery_required_at: "2099-12-22T06:30:00Z"
};

test("explicit timezone converts to UTC without changing date semantics", () => {
    assert.equal(delivery.parseDeliveryRequiredAt(requested, now), expected);
    assert.equal(delivery.parseDeliveryRequiredAt("2028-02-29T12:00Z", now), "2028-02-29T12:00:00.000Z");
});

test("rejects absent, ambiguous, impossible and past customer-required dates", () => {
    for (const value of [null, undefined, "", "2099-12-23", "2099-12-23T10:00",
        "2099-02-29T10:00Z", "2099-04-31T10:00Z", "2099-12-23T24:00Z",
        "2099-12-23T10:00+05:99", "2026-12-21T10:00Z"]) {
        assert.throws(() => delivery.parseDeliveryRequiredAt(value, now), { status: 400 });
    }
});

test("customer date can change after scheduling or approval, but not delivery or release", () => {
    delivery.assertDeliveryRequiredEditable(booking);
    delivery.assertDeliveryRequiredEditable({ ...booking, stage: "allocation_approved", allocation_status: "approved" });
    for (const change of [{ stage: "delivered" }, { delivered_at: new Date() },
        { allocation_status: "expired" }, { stage: "allocated" }, { handover_scheduled_at: null }]) {
        assert.throws(() => delivery.assertDeliveryRequiredEditable({ ...booking, ...change }), { status: 409 });
    }
});

test("gate pass uses latest requested time in IST, preserves gate pass number and escapes HTML", () => {
    const pass = { gate_pass_no: "GP-BR001-26-27-00001", delivery_required_at: expected,
        customer_name: "<script>alert(1)</script>" };
    const result = delivery.withDeliveryRequiredDisplay(pass);
    assert.equal(result.gate_pass_no, pass.gate_pass_no);
    assert.equal(result.delivery_required_display, "23 Dec 2099, 12:00 pm IST");
    assert.equal(delivery.withDeliveryRequiredDisplay({}).delivery_required_display, null);
    const html = delivery.renderIssuedGatePass(pass);
    assert.match(html, /Customer-required delivery date and time/);
    assert.match(html, /23 Dec 2099, 12:00 pm IST/);
    assert.match(html, /GP-BR001-26-27-00001/);
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
});

// Execute the real route handlers with injectable DB/auth stubs, without connecting
// to the user's database. Imports are provided by the isolated test context.
function routes(file, pool, userId = 4) {
    const handlers = new Map();
    const router = new Proxy({}, {
        get: (_, method) => (path, fn) => handlers.set(method + " " + path, fn)
    });
    const src = readFileSync(new URL("../../src/api/" + file, import.meta.url), "utf8")
        .replace(/^import[\s\S]*?from\s+"[^"]+";\s*/gm, "")
        .replace(/export default router;\s*$/, "");
    vm.runInNewContext(src, {
        express: { Router: () => router }, pool,
        resolveUserId: async () => userId, assertCompanyAccess: async () => true,
        ...delivery, console: { error() {} }
    });
    return handlers;
}

function response() {
    return {
        statusCode: 200,
        status(n) { this.statusCode = n; return this; },
        json(body) { this.body = body; return this; },
        set() { return this; },
        type(value) { this.contentType = value; return this; },
        send(body) { this.body = body; return this; }
    };
}

function bookingDb(row, allow = true) {
    const calls = [];
    const client = {
        async query(sql, args = []) {
            calls.push({ sql, args });
            if (/FROM app_test\.bookings\s+WHERE/.test(sql)) return { rowCount: row ? 1 : 0, rows: row ? [row] : [] };
            if (/FROM app_test\.member_roles/.test(sql)) return { rowCount: allow ? 1 : 0 };
            if (/UPDATE app_test\.bookings/.test(sql)) {
                const initial = sql.includes("COALESCE($6");
                return { rowCount: 1, rows: [{
                    ...row,
                    handover_scheduled_at: initial ? args[0] : row.handover_scheduled_at,
                    delivery_required_at: initial ? args[5] ?? row.delivery_required_at : args[0]
                }] };
            }
            return { rowCount: 1, rows: [] };
        },
        release() {}
    };
    return { calls, pool: { connect: async () => client } };
}

test("schedule handler saves required date separately and retains it when omitted", async () => {
    for (const value of [requested, undefined]) {
        const row = { ...booking, stage: "allocated" };
        const { calls, pool } = bookingDb(row);
        const handler = routes("bookings.routes.js", pool).get("patch /:booking_id/schedule-handover");
        const res = response();
        await handler({ params: { booking_id: 14 }, body: {
            company_id: 6, handover_scheduled_at: scheduled, delivery_required_at: value
        } }, res);
        assert.equal(res.statusCode, 200, JSON.stringify(res.body));
        assert.equal(res.body.data.delivery_required_at, value ? expected : row.delivery_required_at);
        const update = calls.find(c => /UPDATE app_test\.bookings/.test(c.sql));
        assert.equal(update.args[0], new Date(scheduled).toISOString());
        assert.equal(update.args[5], value ? expected : null);
        const event = calls.find(c => /INSERT INTO app_test\.booking_events/.test(c.sql));
        assert.equal(JSON.parse(event.args[4]).previous_delivery_required_at, row.delivery_required_at);
        assert.equal(calls.at(-1).sql, "COMMIT");
    }
});

test("manager reschedules approved booking without changing its stage or gate pass", async () => {
    const row = { ...booking, stage: "allocation_approved", allocation_status: "approved" };
    const { calls, pool } = bookingDb(row);
    const handler = routes("bookings.routes.js", pool).get("patch /:booking_id/delivery-required");
    const res = response();
    await handler({ params: { booking_id: 14 }, body: { company_id: 6, delivery_required_at: requested } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.stage, row.stage);
    assert.equal(res.body.data.handover_scheduled_at, scheduled);
    assert.equal(res.body.data.delivery_required_at, expected);
    const update = calls.find(c => /UPDATE app_test\.bookings/.test(c.sql));
    assert.match(update.sql, /SET delivery_required_at = \$1, updated_at = NOW\(\)/);
    assert.doesNotMatch(update.sql, /SET stage|vehicle_gate_passes/);
    const event = calls.find(c => /INSERT INTO app_test\.booking_events/.test(c.sql));
    assert.equal(JSON.parse(event.args[4]).action, "delivery_required_rescheduled");
    assert.equal(calls.at(-1).sql, "COMMIT");
});

test("reschedule rejects wrong role, wrong company/booking, delivery and invalid date without writing", async () => {
    for (const [row, allow, value, code] of [
        [booking, false, requested, 403],
        [null, true, requested, 404],
        [{ ...booking, stage: "delivered" }, true, requested, 409],
        [booking, true, "2099-12-23", 400]
    ]) {
        const { calls, pool } = bookingDb(row, allow);
        const handler = routes("bookings.routes.js", pool).get("patch /:booking_id/delivery-required");
        const res = response();
        await handler({ params: { booking_id: 14 }, body: { company_id: 6, delivery_required_at: value } }, res);
        assert.equal(res.statusCode, code);
        assert.ok(!calls.some(c => /UPDATE app_test\.bookings/.test(c.sql)));
    }
});

test("existing gate-pass GET provides JSON and true HTML for issued passes; pending print blocked", async () => {
    const pass = { id: 3, booking_id: 14, company_id: 6, branch_id: 7, status: "issued",
        gate_pass_no: "GP-TEST", delivery_required_at: expected };
    let current = pass;
    const pool = { query: async (sql) => {
        if (sql.includes("FROM app_test.vehicle_gate_passes gp")) {
            assert.match(sql, /b\.delivery_required_at/);
            return { rowCount: 1, rows: [current] };
        }
        return { rowCount: 1, rows: [] };
    } };
    const handler = routes("vehicleGatePasses.routes.js", pool).get("get /:id");
    for (const format of [undefined, "html"]) {
        const res = response();
        await handler({ params: { id: 3 }, query: { company_id: 6, format } }, res);
        assert.equal(res.statusCode, 200);
        if (format) {
            assert.equal(res.contentType, "html");
            assert.match(res.body, /GP-TEST/);
            assert.match(res.body, /23 Dec 2099, 12:00 pm IST/);
        } else assert.equal(res.body.data.delivery_required_at, expected);
    }
    current = { ...pass, status: "pending" };
    const res = response();
    await handler({ params: { id: 3 }, query: { company_id: 6, format: "html" } }, res);
    assert.equal(res.statusCode, 409);
});

test("gate-pass list and by-booking GET show live requested time after reschedule", async () => {
    let pass = { id: 3, booking_id: 14, company_id: 6, branch_id: 7,
        status: "issued", gate_pass_no: "GP-TEST", delivery_required_at: null };
    const pool = { query: async (sql) => {
        if (sql.includes("FROM app_test.vehicle_gate_passes gp")) {
            assert.match(sql, /b\.delivery_required_at/);
            return { rowCount: 1, rows: [pass] };
        }
        return { rowCount: 1, rows: [] };
    } };
    const handlers = routes("vehicleGatePasses.routes.js", pool);
    let res = response();
    await handlers.get("get /")({ query: { company_id: 6, status: "issued" } }, res);
    assert.equal(res.body.data[0].delivery_required_display, null);
    pass = { ...pass, delivery_required_at: expected };
    res = response();
    await handlers.get("get /by-booking/:booking_id")({
        params: { booking_id: 14 }, query: { company_id: 6 }
    }, res);
    assert.equal(res.body.data.gate_pass_no, "GP-TEST");
    assert.equal(res.body.data.delivery_required_display, "23 Dec 2099, 12:00 pm IST");
});

test("issue response carries requested delivery date from the locked booking", async () => {
    const pass = { id: 3, booking_id: 14, company_id: 6, branch_id: 7, status: "pending" };
    const client = { async query(sql, args) {
        if (/FROM app_test\.vehicle_gate_passes\s+WHERE/.test(sql)) return { rowCount: 1, rows: [pass] };
        if (sql.includes("FROM app_test.member_roles")) return { rowCount: 1 };
        if (sql.includes("FOR UPDATE OF b")) {
            assert.match(sql, /b\.delivery_required_at/);
            return { rowCount: 1, rows: [{ ...booking, stage: "allocation_approved",
                allocation_status: "approved", allocation_approved_at: new Date(),
                delivery_required_at: expected, model_name: "QA BIKE" }] };
        }
        if (sql.includes("FROM app_test.branches")) return { rowCount: 1, rows: [{ code: "BR001" }] };
        if (sql.includes("AS fy_start")) return { rowCount: 1, rows: [{ fy_start: 2026 }] };
        if (sql.includes("INSERT INTO app_test.number_sequences")) return { rowCount: 1, rows: [{ last_number: 1 }] };
        if (sql.includes("UPDATE app_test.vehicle_gate_passes")) return { rowCount: 1,
            rows: [{ ...pass, status: "issued", gate_pass_no: args[0] }] };
        return { rowCount: 1, rows: [] };
    }, release() {} };
    const handlers = routes("vehicleGatePasses.routes.js", { connect: async () => client });
    const res = response();
    await handlers.get("patch /:id/issue")({
        params: { id: 3 }, body: { company_id: 6 }
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.gate_pass_no, "GP-BR001-26-27-00001");
    assert.equal(res.body.data.delivery_required_at, expected);
    assert.equal(res.body.data.delivery_required_display, "23 Dec 2099, 12:00 pm IST");
});
