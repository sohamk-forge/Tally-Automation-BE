import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { prepareBookingInvoice, renderAllocationSlip, validateBookingChargeEntries, assertChargeLedgerNames } from "../../src/services/vehicleSalesInvoice.service.js";
import { prepareSalesBatchLines, normalizeStockName } from "../../src/services/salesBatches.js";

const preview = () => ({
  booking_id: 13, company_id: 6, issues: [], accounting_review_required: true,
  customer: { name: "QA Customer" }, vehicle: { model: "QA BATCH TEST BIKE", colour: "Black",
    chassis_no: "QA-CH-013", key_no: "QA-KEY-013", batch_no: "QA-BATCH-003" },
  sales_ledger: "Sales",
  stock_lines: [{ kind: "vehicle", item_name: "QA BATCH TEST BIKE", tally_stock_item: "QA BATCH TEST BIKE",
    quantity: 1, booking_amount: "1200.00", unit: "nos", batchwise_enabled: true,
    allocated_batch_no: "QA-BATCH-003", godown_name: "Main Location" }],
  ledger_charges: [{ charge_type: "insurance", booking_amount: "0.00", ledger_name: null }],
  amounts: { booking_total: "1200.00", compulsory_accessories: "0.00" }
});
const request = () => ({
  invoice_date: "2026-12-22", accounting_confirmed: true,
  line_taxes: [{ line_index: 0, taxable_amount: 1200, cgst_amount: 0, sgst_amount: 0, igst_amount: 0 }],
  batch_checks: [{ line_index: 0, batch_no: "QA-BATCH-003", godown_name: "Main Location",
    confirmed_in_tally: true, available_quantity: 2 }]
});
const party = { ledger_name: "QA Customer", state: "Maharashtra" };
const create = (p = preview(), r = request()) => prepareBookingInvoice(p, r, party, "QA Company");

test("one booking produces one explicit, reconciled invoice payload; automatic number left empty", () => {
  const result = create();
  assert.equal(result.invoice_no, "");
  assert.equal(result.reference, "BOOKING-13");
  assert.equal(result.grand_total, 1200);
  assert.deepEqual(result.line_items[0].batch_allocations[0],
    { batch_no: "QA-BATCH-003", godown_name: "Main Location", qty: 1, amount: 1200 });
});
test("explicit tax breakdown must equal stored booking amount", () => {
  const r = request();
  Object.assign(r.line_taxes[0], { taxable_amount: 1000, cgst_amount: 100, sgst_amount: 100 });
  const result = create(preview(), r);
  assert.equal(result.grand_total, 1200);
  assert.equal(result.line_items[0].amount, 1000);
  assert.equal(result.line_items[0].batch_allocations[0].amount, 1000);
  r.line_taxes[0].sgst_amount = 99;
  assert.throws(() => create(preview(), r), /approved booking line amount/);
});
test("blocks missing accountant approval, unresolved preview, invalid date", () => {
  assert.throws(() => create(preview(), { ...request(), accounting_confirmed: false }), /approval/);
  assert.throws(() => create({ ...preview(), issues: ["missing ledger"] }), /preview issues/);
  assert.throws(() => create(preview(), { ...request(), invoice_date: "2026-02-30" }), /invoice_date/);
});
test("missing, wrong, insufficient or placeholder batch confirmation blocks posting", () => {
  assert.throws(() => create(preview(), { ...request(), batch_checks: [] }), /Confirm availability/);
  const r = request(); r.batch_checks[0].available_quantity = 0;
  assert.throws(() => create(preview(), r), /Confirm actual batch/);
  r.batch_checks[0].available_quantity = 2; r.batch_checks[0].godown_name = "Wrong";
  assert.throws(() => create(preview(), r), /Confirm actual batch/);
  const p = preview(); p.stock_lines[0].allocated_batch_no = "REPLACE_WITH_AVAILABLE_BATCH";
  assert.throws(() => create(p), /Actual allocated Tally batch/);
});
test("compulsory accessory aggregate still fails closed", () => {
  const p = preview(); p.amounts.compulsory_accessories = "99.00";
  assert.throws(() => create(p), /not supported/);
});
test("optional ordinary accessory is a separate inventory line", () => {
  const p = preview(); p.amounts.booking_total = "1250.00";
  p.stock_lines.push({kind: "accessory", item_name: "Helmet", tally_stock_item: "Helmet",
    quantity: 1, booking_amount: "50.00", unit: "nos", batchwise_enabled: false, godown_name: "Main Location"});
  const r = request(); r.line_taxes.push({line_index:1, taxable_amount:50, cgst_amount:0, sgst_amount:0, igst_amount:0});
  const result = create(p,r);
  assert.equal(result.line_items.length,2); assert.equal(result.grand_total,1250);
  assert.equal(result.line_items[1].item_name,"Helmet");
});
test("allocation print is HTML-escaped and includes voucher and bike details", () => {
  const p = preview(); p.customer.name = "<script>alert(1)</script>";
  const html = renderAllocationSlip({company_name:"QA Company", tally_voucher_number:"1741", invoice_date:"2026-12-22", vehicle_booking_snapshot:{preview:p}});
  assert.ok(html.includes("1741")); assert.ok(html.includes("QA-BATCH-003"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("<script>"));
});
test("payload passes prior batch preparation and real Sales XML generator", () => {
  const invoice = create();
  invoice.line_items = prepareSalesBatchLines(invoice.line_items,
    new Map([[normalizeStockName("QA BATCH TEST BIKE"), {batchwise_enabled:true,unit:"nos"}]]), "Main Location");
  const python = process.platform === "win32" ? "python" : "python3";
  const result = spawnSync(python, [fileURLToPath(new URL("../../src/python/sales_generator.py", import.meta.url))], {
    input: JSON.stringify(invoice), encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /<REFERENCE>BOOKING-13<\/REFERENCE>/);
  assert.match(result.stdout, /<BATCHNAME>QA-BATCH-003<\/BATCHNAME>/);
  assert.match(result.stdout, /<AMOUNT>-1200\.00<\/AMOUNT>/);
  assert.doesNotMatch(result.stdout, /<VOUCHERNUMBER>/);
});

const approvedChargeBooking = () => {
  const p = preview();
  p.amounts.booking_total = "1600.00";
  p.stock_lines.push({kind:"accessory", item_name:"QA TEST HELMET", tally_stock_item:"QA TEST HELMET",
    quantity:1, booking_amount:"200.00", unit:"nos", batchwise_enabled:false, godown_name:"Main Location"});
  p.ledger_charges = [
    {charge_type:"insurance", booking_amount:"100.00", ledger_name:"QA Insurance Charge"},
    {charge_type:"rto", booking_amount:"100.00", ledger_name:"QA RTO Charge"},
    {charge_type:"handling", booking_amount:"0.00", ledger_name:null}
  ];
  const r = request();
  r.line_taxes.push({line_index:1, taxable_amount:200, cgst_amount:0, sgst_amount:0, igst_amount:0});
  r.charge_taxes = ["insurance","rto"].map(charge_type =>
    ({charge_type, taxable_amount:100, cgst_amount:0, sgst_amount:0, igst_amount:0}));
  return {p,r};
};

test("Sales 1743 structure: bike, helmet, two positive charge ledgers and balanced customer amount", () => {
  const {p,r} = approvedChargeBooking();
  const invoice = create(p,r);
  assert.equal(invoice.taxable_amount, 1400);
  assert.equal(invoice.grand_total, 1600);
  assert.equal(invoice.round_off, 0);
  assert.deepEqual(invoice.booking_charge_entries, [
    {charge_type:"insurance", ledger_name:"QA Insurance Charge", amount:100},
    {charge_type:"rto", ledger_name:"QA RTO Charge", amount:100}
  ]);
  invoice.line_items = prepareSalesBatchLines(invoice.line_items, new Map([
    [normalizeStockName("QA BATCH TEST BIKE"), {batchwise_enabled:true,unit:"nos"}],
    [normalizeStockName("QA TEST HELMET"), {batchwise_enabled:false,unit:"nos"}]
  ]), "Main Location");
  const python = process.platform === "win32" ? "python" : "python3";
  const result = spawnSync(python, [fileURLToPath(new URL("../../src/python/sales_generator.py", import.meta.url))],
    {input:JSON.stringify(invoice), encoding:"utf8"});
  assert.equal(result.status,0,result.stderr);
  const xml = result.stdout;
  assert.equal((xml.match(/<ALLINVENTORYENTRIES\.LIST>/g)||[]).length,2);
  assert.doesNotMatch(xml, /<STOCKITEMNAME>QA (Insurance|RTO) Charge/);
  for (const name of ["QA Insurance Charge","QA RTO Charge"]) {
    assert.ok(xml.includes("<LEDGERNAME>"+name+"</LEDGERNAME>"));
    const entry = [...xml.matchAll(/<LEDGERENTRIES\.LIST>([\s\S]*?)<\/LEDGERENTRIES\.LIST>/g)]
      .find(m => m[1].includes("<LEDGERNAME>"+name+"</LEDGERNAME>"))[1];
    assert.match(entry, /<ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE>/);
    assert.match(entry, /<ISPARTYLEDGER>No<\/ISPARTYLEDGER>/);
    assert.match(entry, /<AMOUNT>100\.00<\/AMOUNT>/);
  }
  assert.match(xml, /<AMOUNT>-1600\.00<\/AMOUNT>/);
  assert.doesNotMatch(xml, /<LEDGERNAME>Round Off<\/LEDGERNAME>/);
  const html = renderAllocationSlip({company_name:"QA Company", tally_voucher_number:"1743",
    invoice_date:r.invoice_date, vehicle_booking_snapshot:{preview:p}});
  for (const label of ["QA TEST HELMET","QA Insurance Charge","QA RTO Charge","1600.00"]) assert.ok(html.includes(label));
  // A bad total must never be silently repaired with a round-off ledger.
  invoice.grand_total = 1601;
  const bad = spawnSync(python, [fileURLToPath(new URL("../../src/python/sales_generator.py", import.meta.url))],
    {input:JSON.stringify(invoice), encoding:"utf8"});
  assert.notEqual(bad.status,0);
});

test("all configured non-stock charge types supported in the verified zero-tax format", () => {
  const {p,r} = approvedChargeBooking();
  for (const type of ["hp","ew_tecpac","handling"]) {
    p.ledger_charges = p.ledger_charges.filter(c => c.charge_type !== type);
    p.ledger_charges.push({charge_type:type,booking_amount:"100.00",ledger_name:"QA "+type});
    r.charge_taxes.push({charge_type:type,taxable_amount:100,cgst_amount:0,sgst_amount:0,igst_amount:0});
  }
  p.amounts.booking_total = "1900.00";
  assert.equal(create(p,r).booking_charge_entries.length,5);
});

test("positive charges require exact explicit splits, synced mapping and approved total", () => {
  const {p,r} = approvedChargeBooking();
  assert.throws(() => create(p,{...r, charge_taxes:[]}), /charge_taxes/);
  assert.throws(() => create(p,{...r, charge_taxes:[r.charge_taxes[0],r.charge_taxes[0]]}), /charge_type/);
  assert.throws(() => create(p,{...r, charge_taxes:[{...r.charge_taxes[0],taxable_amount:99},r.charge_taxes[1]]}), /approved booking charge amount/);
  p.ledger_charges[1].ledger_name = null;
  assert.throws(() => create(p,r), /Missing or duplicate charge ledger/);
  p.ledger_charges[1].ledger_name = "QA Insurance Charge";
  assert.throws(() => create(p,r), /Missing or duplicate charge ledger/);
  p.ledger_charges[1].ledger_name = "QA RTO Charge";
  p.amounts.booking_total = "1601.00";
  assert.throws(() => create(p,r), /reconcile/);
});

test("GST with additional charges remains blocked until a verified taxable-charge template exists", () => {
  const {p,r} = approvedChargeBooking();
  Object.assign(r.charge_taxes[0],{taxable_amount:80,cgst_amount:10,sgst_amount:10});
  assert.throws(() => create(p,r), /taxable-charge XML/);
  Object.assign(r.charge_taxes[0],{taxable_amount:100,cgst_amount:0,sgst_amount:0});
  Object.assign(r.line_taxes[0],{taxable_amount:1000,cgst_amount:100,sgst_amount:100});
  assert.throws(() => create(p,r), /taxable-charge XML/);
});

test("worker rejects caller-supplied charges outside linked booking and changed approved snapshot", () => {
  const {p,r} = approvedChargeBooking();
  const invoice = create(p,r);
  const snapshot = {preview:p, charge_taxes:r.charge_taxes};
  const mapping = {sales_ledger:"Sales",cgst_ledger:"Output CGST"};
  assert.deepEqual(validateBookingChargeEntries(invoice,13,snapshot,mapping),invoice.booking_charge_entries);
  assert.throws(() => validateBookingChargeEntries(invoice,null,null,mapping), /booking Sales API/);
  assert.deepEqual(validateBookingChargeEntries(create(),13,{preview:preview()},mapping),[]);
  assert.throws(() => validateBookingChargeEntries({...invoice,booking_charge_entries:[]},13,snapshot,mapping), /approved snapshot/);
  assert.throws(() => validateBookingChargeEntries({...invoice,booking_charge_entries:[
    {...invoice.booking_charge_entries[0],ledger_name:"Changed"},invoice.booking_charge_entries[1]
  ]},13,snapshot,mapping), /approved snapshot/);
  assert.throws(() => assertChargeLedgerNames([{ledger_name:"Output CGST"}],"QA Customer",mapping), /conflicts/);
  assert.throws(() => assertChargeLedgerNames([{ledger_name:"QA Customer"}],"QA Customer",mapping), /conflicts/);
  assert.throws(() => validateBookingChargeEntries({...invoice,round_off:1},13,snapshot,mapping), /verified tax template/);
});
