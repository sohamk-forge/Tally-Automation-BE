import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildVehicleSalesPreview, validateChargeMappings, isSalesPreviewEligible, stockKey, CHARGE_TYPES
} from "../../src/services/vehicleSalesPreview.service.js";

const booking = () => ({
  id: 4, company_id: 4, branch_id: 2, customer_id: 7, customer_name: "xy15",
  vehicle_model: "TVS iQube", colour: "White", chassis_no: "CH-004",
  batch_no: "BATCH004", allocated_at: "2026-12-22T05:00:00Z",
  stage: "allocation_approved", allocation_status: "approved", total: "130000.00",
  tally_godown: "Main Location",
  price_snapshot: {
    ex_showroom: "120000.00", discount: "5000.00", central_subsidy: "0.00",
    final_ex_showroom: "115000.00", handling: "1500.00", insurance: "6000.00",
    rto: "3000.00", hp: "500.00", compulsory_acc: "2000.00",
    optional_accessories_total: "1000.00", ew_tecpac: "1000.00", total: "130000.00"
  },
  accessories: [{ id: 1, name: "Helmet", rate: "1000.00" }]
});
const context = () => ({
  masters: new Map([
    ["tvs iqube", { item_name: "TVS iQube", unit: "nos", batchwise_enabled: true }],
    ["helmet", { item_name: "Helmet", unit: "nos", batchwise_enabled: false }]
  ]),
  mapping: { sales_ledger: "Sales" }, godownExists: true,
  ledgers: new Map([
    ["xy15", { ledger_name: "xy15" }], ["sales", { ledger_name: "Sales" }],
    ...CHARGE_TYPES.map(type => [type, { ledger_name: type }])
  ]),
  chargeMappings: new Map(CHARGE_TYPES.map(type => [type, { ledger_name: type, is_active: true }]))
});

test("booking price reconciles without guessing taxes; accessories are separate stock lines", () => {
  const result = buildVehicleSalesPreview(booking(), context());
  assert.equal(result.amounts.computed_total, "130000.00");
  assert.equal(result.amounts.booking_total, "130000.00");
  assert.equal(result.amounts.other_charges, "12000.00");
  assert.deepEqual(result.stock_lines.map(line => [line.item_name, line.booking_amount]), [["TVS iQube", "115000.00"], ["Helmet", "1000.00"]]);
  assert.equal(result.stock_lines[0].allocated_batch_no, "BATCH004");
  assert.equal(result.stock_lines[1].batchwise_enabled, false);
  assert.deepEqual(result.issues, ["Compulsory accessories require an item-wise stock breakdown"]);
  assert.equal(result.posting_ready, false);
  assert.equal(result.accounting_review_required, true);
});

test("no mappings or synced stock returns actionable issues, not a guessed voucher", () => {
  const result = buildVehicleSalesPreview(booking(), {});
  assert.ok(result.issues.includes("Stock item not synced: TVS iQube"));
  assert.ok(result.issues.includes("Missing or unsynced charge ledger: insurance"));
  assert.ok(result.issues.includes("Sales ledger mapping is missing or unsynced"));
  assert.ok(result.issues.includes("Branch Tally godown is missing or unsynced"));
  assert.equal(result.ledger_charges[0].ledger_name, null);
  assert.equal(result.posting_ready, false);
});

test("unknown batch flag or missing required vehicle batch is detected", () => {
  const b = booking(), c = context();
  b.batch_no = null;
  c.masters.get("helmet").batchwise_enabled = null;
  const result = buildVehicleSalesPreview(b, c);
  assert.ok(result.issues.includes("Allocated vehicle batch number is missing"));
  assert.ok(result.issues.includes("Batch setting unknown: Helmet"));
});

test("active allocation eligibility", () => {
  assert.equal(isSalesPreviewEligible(booking()), true);
  assert.equal(isSalesPreviewEligible({ ...booking(), allocation_status: "allocated" }), true);
  for (const status of ["expired", "pending", "delivered"]) {
    assert.equal(isSalesPreviewEligible({ ...booking(), allocation_status: status }), false);
  }
  assert.equal(isSalesPreviewEligible({ ...booking(), chassis_no: null }), false);
});

test("inactive mappings do not authorize charge ledger", () => {
  const c = context();
  c.chargeMappings.get("insurance").is_active = false;
  assert.ok(buildVehicleSalesPreview(booking(), c).issues.includes("Missing or unsynced charge ledger: insurance"));
});

test("invalid and duplicate charge mappings rejected", () => {
  assert.throws(() => validateChargeMappings([]), /mappings/);
  assert.throws(() => validateChargeMappings([{ charge_type: "other", ledger_name: "Sales" }]), /Invalid charge_type/);
  assert.throws(() => validateChargeMappings([{ charge_type: "rto", ledger_name: " " }]), /ledger_name/);
  assert.throws(() => validateChargeMappings([{ charge_type: "rto", ledger_name: "x", is_active: "false" }]), /boolean/);
  assert.throws(() => validateChargeMappings([{ charge_type: "rto", ledger_name: "x" }, { charge_type: "rto", ledger_name: "y" }]), /Duplicate/);
  assert.deepEqual(validateChargeMappings([{ charge_type: "rto", ledger_name: " RTO Charges " }]), [{ charge_type: "rto", ledger_name: "RTO Charges", is_active: true }]);
  assert.equal(stockKey(" TVS  iQube "), "tvs iqube");
});

test("price mismatch detected and invalid amount rejected", () => {
  const b = booking();
  b.total = "131000.00";
  assert.ok(buildVehicleSalesPreview(b, context()).issues.includes("Booking price breakdown does not reconcile with booking total"));
  b.price_snapshot.handling = "-1";
  assert.throws(() => buildVehicleSalesPreview(b, context()), /Invalid monetary amount: handling/);
});

test("even fully reconciled preview does not permit voucher posting", () => {
  const b = booking();
  b.price_snapshot.compulsory_acc = "0.00";
  b.total = b.price_snapshot.total = "128000.00";
  const result = buildVehicleSalesPreview(b, context());
  assert.deepEqual(result.issues, []);
  assert.equal(result.posting_ready, false);
});

test("stock lines use the mapped Tally item name", () => {
  const b = booking(), c = context();
  b.tally_item_name = "IQUBE S WHITE";
  b.accessories = [{ id: 1, name: "Helmet", rate: "1000.00", tally_item_name: "HELMET ISI" }];
  c.masters = new Map([
    ["iqube s white", { item_name: "IQUBE S WHITE", unit: "nos", batchwise_enabled: true }],
    ["helmet isi", { item_name: "HELMET ISI", unit: "nos", batchwise_enabled: false }]
  ]);
  const result = buildVehicleSalesPreview(b, c);
  assert.deepEqual(result.stock_lines.map(line => line.tally_stock_item), ["IQUBE S WHITE", "HELMET ISI"]);
  assert.ok(!result.issues.some(issue => issue.startsWith("Stock item not synced")));
  assert.equal(result.vehicle.model, "TVS iQube");
});

test("a mapped model with no item in the booked colour is an issue, not a guess", () => {
  const b = booking(), c = context();
  b.model_mapped = true;
  b.tally_item_name = null;
  const result = buildVehicleSalesPreview(b, c);
  assert.equal(result.stock_lines[0].tally_stock_item, null);
  assert.ok(result.issues.includes("No Tally item is mapped for TVS iQube in White"));
});
