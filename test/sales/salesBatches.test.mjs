import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareSalesBatchLines } from "../../src/services/salesBatches.js";

const accessory = { item_name: "Mirror", quantity: 1, amount: 100, rate: 100, godown_name: "Main Location" };
const bike = {
  item_name: "Bike", quantity: 2, amount: 100000, rate: 50000,
  batch_allocations: [
    { batch_no: "B-001", godown_name: "Main Location", qty: 1, amount: 50000 },
    { batch_no: "B-002 & A", godown_name: "Store B", qty: 1, amount: 50000 }
  ]
};
const masters = new Map([
  ["mirror", { batchwise_enabled: false, unit: "Nos" }],
  ["bike", { batchwise_enabled: true, unit: "Nos" }]
]);
const generator = fileURLToPath(new URL("../../src/python/sales_generator.py", import.meta.url));
const python = process.env.PYTHON_EXECUTABLE || (process.platform === "win32" ? "python" : "python3");

function xml(lines, extra = {}) {
  const prepared = prepareSalesBatchLines(lines, masters);
  const amount = lines.reduce((acc, l) => acc + Math.abs(l.amount), 0);
  const cwd = mkdtempSync(join(tmpdir(), "sales-batch-test-"));
  try {
    const result = spawnSync(python, [generator], {
      cwd, encoding: "utf8",
      input: JSON.stringify({
        company: "Demo Company", customer_name: "Test Customer",
        customer_state: "Maharashtra", company_state: "Maharashtra",
        invoice_date: "2026-12-22", sales_ledger: "Sales",
        cgst_ledger: "Output CGST", sgst_ledger: "Output SGST",
        cgst_amount: 9, sgst_amount: 9, rounded_off_ledger: "Round Off",
        grand_total: amount + 18.25, round_off: 0.25,
        voucher_number: "S-0001", line_items: prepared, ...extra
      })
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
test("master determines batch mode rather than caller flag", () => {
  assert.equal(prepareSalesBatchLines([{ ...accessory, batchwise_enabled: true }], masters)[0].batchwise_enabled, false);
  assert.equal(prepareSalesBatchLines([{ ...bike, batchwise_enabled: false }], masters)[0].batchwise_enabled, true);
});
test("non-batch sale retains original envelope", () => {
  const out = xml([accessory]);
  assert.match(out, /<TALLYREQUEST>Import<\/TALLYREQUEST>/);
  assert.match(out, /<RATE>100.00<\/RATE>/);
  assert.doesNotMatch(out, /<BATCHALLOCATIONS.LIST>|<IMPORTDATA>/);
});
test("sales batch template, positive allocations, negative party ledger", () => {
  const out = xml([bike]);
  assert.match(out, /<TALLYREQUEST>Import Data<\/TALLYREQUEST>/);
  assert.match(out, /<VOUCHER VCHTYPE="Sales" OBJVIEW="Invoice Voucher View" ACTION="Create">/);
  assert.match(out, /<RATE>50000.00\/Nos<\/RATE>/);
  assert.match(out, /<ACTUALQTY>2.0 Nos<\/ACTUALQTY>/);
  assert.equal((out.match(/<BATCHALLOCATIONS.LIST>/g) || []).length, 2);
  assert.match(out, /<BATCHNAME>B-001<\/BATCHNAME>/);
  assert.match(out, /<BATCHNAME>B-002 &amp; A<\/BATCHNAME>/);
  assert.match(out, /<DESTINATIONGODOWNNAME>Store B<\/DESTINATIONGODOWNNAME>/);
  assert.match(out, /<AMOUNT>50000.00<\/AMOUNT>/);
  assert.match(out, /<AMOUNT>-100018.25<\/AMOUNT>/);
  assert.match(out, /<LEDGERNAME>Output CGST<\/LEDGERNAME>/);
  assert.match(out, /<LEDGERNAME>Output SGST<\/LEDGERNAME>/);
  assert.match(out, /<LEDGERNAME>Round Off<\/LEDGERNAME>/);
});
test("mixed invoice includes ordinary inventory entries and batch entries", () => {
  const out = xml([bike, accessory]);
  assert.equal((out.match(/<ALLINVENTORYENTRIES.LIST>/g) || []).length, 2);
  assert.equal((out.match(/<BATCHALLOCATIONS.LIST>/g) || []).length, 2);
  assert.match(out, /<STOCKITEMNAME>Mirror<\/STOCKITEMNAME>/);
});
test("automatic numbering leaves VOUCHERNUMBER absent", () => {
  assert.doesNotMatch(xml([bike], { voucher_number: "" }), /<VOUCHERNUMBER>/);
});
test("existing invoice and alter numbering remain unchanged", () => {
  assert.match(xml([bike], { invoice_no: "OLD" }), /<VOUCHERNUMBER>OLD<\/VOUCHERNUMBER>/);
  const out = xml([bike], { alter_voucher_number: "1390", alter_voucher_date: "20261222" });
  assert.match(out, /ACTION="Alter"/);
  assert.match(out, /TAGVALUE="1390"/);
  assert.match(out, /<VOUCHERNUMBER>1390<\/VOUCHERNUMBER>/);
});
test("accept qty alias and use synced stock unit", () => {
  const { quantity, ...other } = bike;
  const normalized = prepareSalesBatchLines([{ ...other, qty: quantity }], masters)[0];
  assert.equal(normalized.qty, 2);
  assert.equal(normalized.quantity, 2);
  assert.equal(normalized.unit, "Nos");
});
test("reject missing batch allocations", () => {
  assert.throws(() => prepareSalesBatchLines([{ ...bike, batch_allocations: [] }], masters), /batch_allocations required/);
});
test("reject quantity mismatch", () => {
  assert.throws(() => prepareSalesBatchLines([{ ...bike, quantity: 3 }], masters), /quantities must add up/);
});
test("reject amount mismatch", () => {
  assert.throws(() => prepareSalesBatchLines([{ ...bike, amount: 100001 }], masters), /amounts must add up/);
});
test("reject unknown setting and request re-sync", () => {
  assert.throws(() => prepareSalesBatchLines([bike], new Map()), /Re-sync Stock Group Summary/);
});
test("reject batches on non-batch stock", () => {
  assert.throws(() => prepareSalesBatchLines([{ ...accessory, batch_allocations: bike.batch_allocations }], masters), /not batch-enabled/);
});
test("reject missing batch name or godown", () => {
  const bad = { ...bike, batch_allocations: [{ qty: 2, amount: 100000, batch_no: "B-1" }] };
  assert.throws(() => prepareSalesBatchLines([bad], masters), /godown_name/);
});
test("zero amount on batch line is not replaced by ordinary rate fallback", () => {
  const free = { ...bike, amount: 0, batch_allocations: [{ batch_no: "B-1", godown_name: "Main Location", qty: 2, amount: 0 }] };
  const out = xml([free]);
  assert.match(out, /<AMOUNT>0.00<\/AMOUNT>/);
  assert.doesNotMatch(out, /<AMOUNT>100000.00<\/AMOUNT>/);
});
