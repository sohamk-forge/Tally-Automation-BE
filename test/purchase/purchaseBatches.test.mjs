import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseBatchwiseFlag, preparePurchaseBatchLines } from "../../src/services/purchaseBatches.js";

const ordinary = { item_name: "Mirror", qty: 1, amount: 100, unit: "Nos", rate: 100, godown_name: "Main Location" };
const batched = {
  item_name: "Bike", qty: 2, amount: 100000, rate: 50000, unit: "Nos",
  batch_allocations: [
    { batch_no: "B-001", godown_name: "Main Location", qty: 1, amount: 50000 },
    { batch_no: "B-002 & A", godown_name: "Store B", qty: 1, amount: 50000 }
  ]
};
const settings = new Map([["mirror", false], ["bike", true]]);
const generator = fileURLToPath(new URL("../../src/python/generator.py", import.meta.url));
const python = process.env.PYTHON_EXECUTABLE || (process.platform === "win32" ? "python" : "python3");

function xml(lines, extra = {}) {
  const prepared = preparePurchaseBatchLines(lines, settings);
  const amount = lines.reduce((acc, l) => acc + l.amount, 0);
  const result = spawnSync(python, [generator], {
    input: JSON.stringify({
      company: "Demo Company", vendor_name: "Demo Supplier", invoice_date: "2026-12-22",
      invoice_no: "SUP-01", voucher_number: "PUR-01", purchase_ledger: "Purchase",
      cgst_ledger: "CGST", sgst_ledger: "SGST", cgst_amount: 9, sgst_amount: 9,
      rounded_off_ledger: "Round Off", grand_total: amount + 18.25,
      line_items: prepared, ...extra
    }),
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("parse stock master flag and preserve unknown status", () => {
  assert.equal(parseBatchwiseFlag("Yes"), true);
  assert.equal(parseBatchwiseFlag("No"), false);
  assert.equal(parseBatchwiseFlag({ "#text": "Yes" }), true);
  assert.equal(parseBatchwiseFlag(undefined), null);
  assert.equal(parseBatchwiseFlag("unexpected"), null);
});
test("stock master flag, not caller flag, determines XML", () => {
  assert.equal(preparePurchaseBatchLines([{ ...ordinary, batchwise_enabled: true }], settings)[0].batchwise_enabled, false);
  assert.equal(preparePurchaseBatchLines([{ ...batched, batchwise_enabled: false }], settings)[0].batchwise_enabled, true);
});
test("legacy non-batch XML stays in existing envelope", () => {
  const out = xml([ordinary]);
  assert.match(out, /<TALLYREQUEST>Import<\/TALLYREQUEST>/);
  assert.match(out, /<GODOWNNAME>Main Location<\/GODOWNNAME>/);
  assert.doesNotMatch(out, /BATCHALLOCATIONS|IMPORTDATA/);
});
test("batch voucher uses supplied import envelope, supports multiple batches", () => {
  const out = xml([batched]);
  assert.match(out, /<TALLYREQUEST>Import Data<\/TALLYREQUEST>/);
  assert.match(out, /<REPORTNAME>Vouchers<\/REPORTNAME>/);
  assert.match(out, /OBJVIEW="Invoice Voucher View"/);
  assert.equal((out.match(/<BATCHALLOCATIONS.LIST>/g) || []).length, 2);
  assert.match(out, /<BATCHNAME>B-001<\/BATCHNAME>/);
  assert.match(out, /<BATCHNAME>B-002 &amp; A<\/BATCHNAME>/);
  assert.match(out, /<DESTINATIONGODOWNNAME>Store B<\/DESTINATIONGODOWNNAME>/);
  assert.match(out, /<AMOUNT>-50000.00<\/AMOUNT>/);
  assert.match(out, /<VOUCHERNUMBER>PUR-01<\/VOUCHERNUMBER>/);
  assert.match(out, /<REFERENCE>SUP-01<\/REFERENCE>/);
  assert.match(out, /<LEDGERNAME>CGST<\/LEDGERNAME>/);
  assert.match(out, /<LEDGERNAME>SGST<\/LEDGERNAME>/);
  assert.match(out, /<LEDGERNAME>Round Off<\/LEDGERNAME>/);
});
test("automatic-number voucher leaves VOUCHERNUMBER absent", () => {
  assert.doesNotMatch(xml([batched], { voucher_number: "" }), /<VOUCHERNUMBER>/);
});
test("mixed invoice includes both stock items but only batch allocations for Bike", () => {
  const out = xml([ordinary, batched]);
  assert.equal((out.match(/<ALLINVENTORYENTRIES.LIST>/g) || []).length, 2);
  assert.equal((out.match(/<BATCHALLOCATIONS.LIST>/g) || []).length, 2);
  assert.match(out, /<STOCKITEMNAME>Mirror<\/STOCKITEMNAME>/);
});
test("reject missing allocations", () => {
  assert.throws(() => preparePurchaseBatchLines([{ ...batched, batch_allocations: [] }], settings), /batch_allocations required/);
});
test("reject batch quantities mismatch", () => {
  assert.throws(() => preparePurchaseBatchLines([{ ...batched, qty: 3 }], settings), /quantities must add up/);
});
test("reject batch amounts mismatch", () => {
  assert.throws(() => preparePurchaseBatchLines([{ ...batched, amount: 100001 }], settings), /amounts must add up/);
});
test("reject unknown stock batch setting rather than silently use old XML", () => {
  assert.throws(() => preparePurchaseBatchLines([ordinary], new Map()), /Re-sync Stock Group Summary/);
});
test("reject batch data for non-batch item", () => {
  assert.throws(() => preparePurchaseBatchLines([{ ...ordinary, batch_allocations: batched.batch_allocations }], settings), /not batch-enabled/);
});
test("reject blank godown or batch number", () => {
  assert.throws(() => preparePurchaseBatchLines([{ ...batched, batch_allocations: [{ qty: 2, amount: 100000, batch_no: "B-1" }] }], settings), /godown_name/);
  assert.throws(() => preparePurchaseBatchLines([{ ...batched, batch_allocations: [{ qty: 2, amount: 100000, godown_name: "Main Location" }] }], settings), /batch_no/);
});
test("godown can fall back to line or invoice", () => {
  const input = { ...batched, batch_allocations: [{ qty: 2, amount: 100000, batch_no: "B-1" }] };
  assert.equal(preparePurchaseBatchLines([input], settings, "Main Location")[0].batch_allocations[0].godown_name, "Main Location");
});
