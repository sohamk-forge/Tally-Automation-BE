// Which page permission each request needs. A role set up by the IT Team only reaches a screen's data
// when it holds the page, so Purchase Excel and Exchanges must be named here.
import test from "node:test";
import assert from "node:assert/strict";
import { ruleFor } from "../../src/config/pageRules.js";
import { PAGE_KEYS, EDITABLE_PAGE_KEYS } from "../../src/utils/pagePermissions.js";

const read = (p) => ruleFor(p)?.[0] ?? [];
const write = (p) => ruleFor(p)?.[1] ?? [];

test("Exchanges data needs the exchanges page and nothing else", () => {
  for (const p of ["/api/exchange-bikes", "/api/exchange-bikes/12", "/api/brokers", "/api/bookings/exchange-pending", "/api/bookings/55/exchange-approval", "/api/bookings/55/exchange-revision"]) {
    assert.deepEqual(read(p), ["exchanges"], `${p} read`);
    assert.deepEqual(write(p), ["exchanges"], `${p} write`);
  }
});

test("approving an exchange stays a change, not a view", () => {
  assert.notEqual(write("/api/bookings/55/exchange-approval"), "general");
  assert.deepEqual(write("/api/bookings/55/exchange-approval"), ["exchanges"]);
});

test("other booking requests are not opened up by the exchange rules", () => {
  assert.ok(!read("/api/bookings").includes("exchanges"));
  assert.ok(!write("/api/bookings/55/cancel").includes("exchanges"));
});

test("Purchase Excel's own endpoints need the purchase_excel page and nothing else", () => {
  for (const p of ["/api/bulk-purchase-upload", "/api/bulk-purchase-upload/abc/status", "/api/vendor-gstin-mapping"]) {
    assert.deepEqual(read(p), ["purchase_excel"], `${p} read`);
    assert.deepEqual(write(p), ["purchase_excel"], `${p} write`);
  }
});

test("endpoints Purchase Excel shares with other screens open for both", () => {
  for (const p of ["/api/invoices", "/api/invoice", "/api/push", "/api/godowns", "/api/stock"]) {
    assert.ok(read(p).includes("purchase_excel"), `${p} read`);
  }
  assert.ok(read("/api/invoices").includes("invoices"));
  assert.ok(write("/api/push").includes("purchase_excel") && write("/api/push").includes("invoices"));
});

test("Purchase Excel and Exchanges are ordinary pages for Accountant and Staff too", () => {
  for (const k of ["purchase_excel", "exchanges"]) {
    assert.ok(PAGE_KEYS.includes(k), `${k} in PAGE_KEYS`);
    assert.ok(EDITABLE_PAGE_KEYS.includes(k), `${k} switchable in Team & Access`);
  }
});

test("Banking and Challans changes need those pages' edit rights", () => {
  assert.ok(write("/api/push-bank").includes("banking"));
  assert.ok(write("/api/v1/challan").includes("challans"));
});

test("vehicle stock mapping is changed only with Sync access", () => {
  assert.deepEqual(write("/api/vehicle-stock/mapping"), ["sync"]);
  assert.ok(read("/api/vehicle-stock/sellable").includes("customer_onboarding"));
});
