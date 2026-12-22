import { CHARGE_TYPES, stockKey } from "./vehicleSalesPreview.service.js";

// Booking amounts are the approved gross amounts. The accountant supplies the
// explicit net/tax split; never infer a GST rate from a product name or charge.
const cents = (value, field) => {
  if (!["number", "string"].includes(typeof value) ||
      !/^\d{1,12}(\.\d{1,2})?$/.test(String(value))) throw new Error("Invalid amount: " + field);
  const [whole, fraction = ""] = String(value).split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
};
const amount = n => (n / 100).toFixed(2);
const text = v => String(v ?? "").trim();
const validDate = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value);
  return Number.isFinite(d.valueOf()) && d.toISOString().slice(0, 10) === value;
};

// Only the separately posted zero-GST charge template has been verified in
// Tally (Sales 1743). Do not infer assessable-value treatment from a name.
export function prepareBookingChargeEntries(preview, request) {
  const charges = preview.ledger_charges.filter(c => cents(c.booking_amount, c.charge_type) > 0);
  const splits = request.charge_taxes ?? [];
  if (!Array.isArray(splits) || splits.length !== charges.length)
    throw new Error("Provide one explicit charge_taxes entry per positive booking charge");
  const types = new Set();
  const ledgerNames = new Set();
  return charges.map(charge => {
    const type = charge.charge_type;
    const ledger = text(charge.ledger_name);
    if (!CHARGE_TYPES.includes(type) || types.has(type)) throw new Error("Invalid or duplicate booking charge: " + type);
    types.add(type);
    if (!ledger || ledgerNames.has(stockKey(ledger))) throw new Error("Missing or duplicate charge ledger: " + type);
    ledgerNames.add(stockKey(ledger));
    const matches = splits.filter(s => s?.charge_type === type);
    if (matches.length !== 1) throw new Error("charge_taxes must match each positive charge_type exactly once");
    const split = matches[0];
    const base = cents(split.taxable_amount, type + " amount");
    const c = cents(split.cgst_amount, type + " CGST");
    const s = cents(split.sgst_amount, type + " SGST");
    const t = cents(split.igst_amount, type + " IGST");
    if (base <= 0 || base + c + s + t !== cents(charge.booking_amount, type))
      throw new Error("Charge " + type + " net plus taxes must equal approved booking charge amount");
    if (c || s || t) throw new Error("GST on additional charges requires a verified taxable-charge XML template");
    return { charge_type: type, ledger_name: ledger, amount: Number(amount(base)) };
  });
}

export function assertChargeLedgerNames(entries, partyName, mapping) {
  const reserved = new Set([partyName, ...[
    "sales_ledger", "cgst_ledger", "sgst_ledger", "igst_ledger",
    "tds_ledger", "cess_ledger", "rounded_off_ledger"
  ].map(k => mapping?.[k])].filter(Boolean).map(stockKey));
  for (const entry of entries) {
    const key = stockKey(entry.ledger_name);
    if (!key || reserved.has(key)) throw new Error("Charge ledger conflicts with a party, Sales, or tax ledger: " + entry.ledger_name);
    // Existing PDF classifies tax and rounding ledgers by these name patterns.
    if (/cgst|sgst|igst|utgst|round/i.test(key)) throw new Error("Charge ledger conflicts with PDF tax/round-off classification: " + entry.ledger_name);
  }
}

export function validateBookingChargeEntries(invoice, bookingId, snapshot, mapping) {
  const actual = invoice.booking_charge_entries ?? [];
  if (!Array.isArray(actual)) throw new Error("Invalid booking_charge_entries");
  if (bookingId == null) {
    if (actual.length) throw new Error("Additional charge entries require the accountant-approved booking Sales API");
    return [];
  }
  const expected = prepareBookingChargeEntries(snapshot.preview, { charge_taxes: snapshot.charge_taxes });
  if (actual.length !== expected.length || expected.some((item, i) =>
    actual[i]?.charge_type !== item.charge_type ||
    actual[i]?.ledger_name !== item.ledger_name ||
    actual[i]?.amount !== item.amount))
    throw new Error("Booking charge payload differs from the approved snapshot");
  assertChargeLedgerNames(expected, invoice.customer_name, mapping);
  if (expected.length && [invoice.cgst_amount, invoice.sgst_amount, invoice.igst_amount,
      invoice.tds_amount, invoice.cess_amount, invoice.round_off]
      .some(value => Number(value || 0) !== 0))
    throw new Error("Charged invoices with GST/TDS/cess/round-off require a verified tax template");
  return expected;
}

export function prepareBookingInvoice(preview, request, party, companyName) {
  if (preview.issues.length) throw new Error("Resolve booking preview issues before posting");
  if (preview.accounting_review_required !== true || request?.accounting_confirmed !== true)
    throw new Error("Explicit accountant approval is required");
  if (!validDate(request.invoice_date)) throw new Error("Valid invoice_date (YYYY-MM-DD) is required");
  if (cents(preview.amounts.compulsory_accessories, "compulsory_accessories") !== 0)
    throw new Error("Compulsory accessories are not supported without an item-wise stock breakdown");
  const chargeEntries = prepareBookingChargeEntries(preview, request);
  assertChargeLedgerNames(chargeEntries, party?.ledger_name, { sales_ledger: preview.sales_ledger });

  const splits = request.line_taxes;
  if (!Array.isArray(splits) || splits.length !== preview.stock_lines.length)
    throw new Error("Provide one explicit line_taxes entry per preview stock line, in preview order");
  const checks = request.batch_checks ?? [];
  if (!Array.isArray(checks)) throw new Error("batch_checks must be an array");
  const batchCount = preview.stock_lines.filter(l => l.batchwise_enabled === true).length;
  if (checks.length !== batchCount) throw new Error("Confirm availability in Tally for each batch-enabled stock line");
  const batchUse = new Set();
  let net = 0, cgst = 0, sgst = 0, igst = 0;
  const lines = preview.stock_lines.map((line, i) => {
    const split = splits[i];
    if (!split || split.line_index !== i) throw new Error("line_taxes must match preview stock line indexes");
    const base = cents(split.taxable_amount, "taxable_amount");
    const c = cents(split.cgst_amount, "cgst_amount");
    const s = cents(split.sgst_amount, "sgst_amount");
    const t = cents(split.igst_amount, "igst_amount");
    if (base <= 0 || base + c + s + t !== cents(line.booking_amount, "booking_amount"))
      throw new Error("Line " + i + " net plus taxes must equal the approved booking line amount");
    if ((t && (c || s)) || Math.abs(c - s) > 1) throw new Error("Invalid GST split on line " + i);
    if (!line.tally_stock_item || !line.unit || !line.godown_name || line.quantity !== 1 ||
        typeof line.batchwise_enabled !== "boolean") throw new Error("Stock master or unit unavailable on line " + i);
    net += base; cgst += c; sgst += s; igst += t;
    const invoiceLine = {
      item_name: line.tally_stock_item, quantity: 1, unit: line.unit,
      rate: Number(amount(base)), amount: Number(amount(base)),
      cgst_rate: c / base * 100, sgst_rate: s / base * 100, igst_rate: t / base * 100,
      godown_name: line.godown_name, ledger: preview.sales_ledger
    };
    if (line.batchwise_enabled) {
      const batch = text(line.allocated_batch_no);
      if (!batch || /^REPLACE_WITH/i.test(batch)) throw new Error("Actual allocated Tally batch is required");
      const confirmed = checks.find(ch => ch?.line_index === i);
      if (!confirmed || confirmed.confirmed_in_tally !== true ||
          text(confirmed.batch_no) !== batch || text(confirmed.godown_name) !== line.godown_name ||
          typeof confirmed.available_quantity !== "number" || !Number.isFinite(confirmed.available_quantity) ||
          confirmed.available_quantity < 1)
        throw new Error("Confirm actual batch and godown availability in Tally for line " + i);
      const batchKey = [line.tally_stock_item, line.godown_name, batch].join("\u0000");
      if (batchUse.has(batchKey)) throw new Error("Repeated batch line requires stock reconciliation");
      batchUse.add(batchKey);
      invoiceLine.batch_allocations = [{ batch_no: batch, godown_name: line.godown_name,
        qty: 1, amount: Number(amount(base)) }];
    }
    return invoiceLine;
  });
  if (chargeEntries.length && (cgst || sgst || igst))
    throw new Error("GST on invoices with additional charges requires a verified taxable-charge XML template");
  const chargeTotal = chargeEntries.reduce((sum, charge) => sum + cents(charge.amount, charge.charge_type), 0);
  if (igst && (cgst || sgst)) throw new Error("Invoice cannot mix CGST/SGST with IGST");
  if (net + chargeTotal + cgst + sgst + igst !== cents(preview.amounts.booking_total, "booking_total"))
    throw new Error("Final invoice must reconcile to approved booking total");
  if (!party?.ledger_name || !preview.sales_ledger || !companyName) throw new Error("Company/party/Sales ledger missing");
  return {
    invoice_date: request.invoice_date, invoice_no: "", company: companyName,
    reference: "BOOKING-" + preview.booking_id,
    narration: "Vehicle booking " + preview.booking_id + "; chassis " + preview.vehicle.chassis_no +
      "; batch " + text(preview.vehicle.batch_no),
    customer_name: party.ledger_name, party_ledger: party.ledger_name,
    customer_gstin: party.gstin || "", gstin: party.gstin || "",
    customer_state: party.state || "", godown_name: lines[0].godown_name,
    sales_ledger: preview.sales_ledger, line_items: lines,
    ...(chargeEntries.length ? { booking_charge_entries: chargeEntries } : {}),
    taxable_amount: Number(amount(net)), cgst_amount: Number(amount(cgst)),
    sgst_amount: Number(amount(sgst)), igst_amount: Number(amount(igst)),
    grand_total: Number(amount(net + chargeTotal + cgst + sgst + igst)), round_off: 0,
    tds_amount: 0, cess_amount: 0
  };
}

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
export function renderAllocationSlip(row) {
  const snapshot = typeof row.vehicle_booking_snapshot === "string"
    ? JSON.parse(row.vehicle_booking_snapshot) : row.vehicle_booking_snapshot;
  const p = snapshot.preview;
  const details = [
    ["Sales voucher number", row.tally_voucher_number], ["Booking ID", p.booking_id],
    ["Voucher date", row.invoice_date], ["Customer", p.customer.name],
    ["Vehicle model", p.vehicle.model], ["Colour", p.vehicle.colour],
    ["Chassis number", p.vehicle.chassis_no], ["Key number", p.vehicle.key_no],
    ["Batch number", p.vehicle.batch_no], ["Godown", p.stock_lines[0]?.godown_name],
    ...p.stock_lines.filter(line => line.kind === "accessory").map(line =>
      ["Accessory: " + line.item_name + " (INR)", line.booking_amount]),
    ...(p.ledger_charges || []).filter(charge => Number(charge.booking_amount) > 0).map(charge =>
      [charge.ledger_name || charge.charge_type, charge.booking_amount]),
    ["Booking total (INR)", p.amounts.booking_total]
  ];
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bike allocation slip</title>' +
    '<style>body{font:14px system-ui,sans-serif;color:#17212c;max-width:720px;margin:40px auto;padding:20px} h1{font-size:26px} table{border-collapse:collapse;width:100%} th,td{padding:12px;text-align:left;border-bottom:1px solid #ccc} th{width:42%} footer{margin-top:60px;display:flex;justify-content:space-between} @media print{button{display:none}body{margin:0;padding:0}}</style></head><body>' +
    '<header><h1>Bike allocation slip</h1><p>' + escapeHtml(row.company_name) + '</p></header>' +
    '<table>' + details.map(([k,v]) => '<tr><th>' + escapeHtml(k) + '</th><td>' + escapeHtml(v || "—") + '</td></tr>').join("") +
    '</table><footer><span>Customer signature</span><span>Authorized signature</span></footer></body></html>';
}
