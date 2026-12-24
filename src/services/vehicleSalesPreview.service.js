// Read-only breakdown of the stored booking price. Amounts are booking
// amounts, NOT taxable amounts: the accountant must review GST treatment.
export const CHARGE_TYPES = ["insurance", "rto", "handling", "hp", "ew_tecpac"];
const toAmount = paise => (paise / 100).toFixed(2);

function parseObject(value, defaultValue) {
  if (value === null || value === undefined) return defaultValue;
  return typeof value === "string" ? JSON.parse(value) : value;
}

function toPaise(value, label, { optional = false } = {}) {
  if (optional && value == null) return 0;
  if (!["number", "string"].includes(typeof value) || !/^\d{1,12}(\.\d{1,2})?$/.test(String(value))) {
    throw new Error("Invalid monetary amount: " + label);
  }
  const [whole, fraction = ""] = String(value).split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export const stockKey = name => String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export function isSalesPreviewEligible(booking) {
  return ["allocated", "approved"].includes(booking.allocation_status) &&
    Boolean(booking.allocated_at && booking.chassis_no);
}

export function validateChargeMappings(mappings) {
  if (!Array.isArray(mappings) || !mappings.length || mappings.length > CHARGE_TYPES.length) {
    throw new Error("mappings must contain 1 to " + CHARGE_TYPES.length + " charge mappings");
  }
  const seen = new Set();
  return mappings.map(mapping => {
    if (!mapping || !CHARGE_TYPES.includes(mapping.charge_type)) throw new Error("Invalid charge_type");
    if (seen.has(mapping.charge_type)) throw new Error("Duplicate charge_type: " + mapping.charge_type);
    seen.add(mapping.charge_type);
    if (typeof mapping.ledger_name !== "string" || !mapping.ledger_name.trim()) throw new Error("ledger_name is required");
    if (mapping.is_active !== undefined && typeof mapping.is_active !== "boolean") throw new Error("is_active must be boolean");
    return {
      charge_type: mapping.charge_type,
      ledger_name: mapping.ledger_name.trim(),
      is_active: mapping.is_active ?? true
    };
  });
}

export function buildVehicleSalesPreview(booking, context) {
  const { masters = new Map(), mapping = null, ledgers = new Map(),
    chargeMappings = new Map(), godownExists = false } = context;
  const issues = [];
  const snapshot = parseObject(booking.price_snapshot, {});
  const accessories = parseObject(booking.accessories, []);
  if (!snapshot || typeof snapshot !== "object" || !Array.isArray(accessories)) {
    throw new Error("Invalid booking price snapshot or accessory snapshot");
  }

  const gross = toPaise(booking.total, "booking.total");
  const originalPrice = toPaise(snapshot.ex_showroom, "ex_showroom");
  const discount = toPaise(snapshot.discount, "discount", { optional: true });
  const subsidy = toPaise(snapshot.central_subsidy, "central_subsidy", { optional: true });
  const computedBikePrice = originalPrice - discount - subsidy;
  if (computedBikePrice < 0) throw new Error("Invalid negative vehicle price");
  const bikePrice = snapshot.final_ex_showroom == null
    ? computedBikePrice : toPaise(snapshot.final_ex_showroom, "final_ex_showroom");
  if (bikePrice !== computedBikePrice) issues.push("Vehicle price snapshot does not match ex-showroom less discount/subsidy");
  const compulsory = toPaise(snapshot.compulsory_acc, "compulsory_acc", { optional: true });
  let optionalTotal = 0;
  const accessoryLines = accessories.map(item => {
    const amount = toPaise(item.rate, "accessory rate");
    optionalTotal += amount;
    return { kind: "accessory", accessory_id: item.id, item_name: item.tally_item_name || item.name, quantity: 1, booking_amount: toAmount(amount) };
  });
  if (snapshot.optional_accessories_total != null &&
      optionalTotal !== toPaise(snapshot.optional_accessories_total, "optional_accessories_total")) {
    issues.push("Optional accessory total does not match the stored item breakdown");
  }

  const stockLines = [
    { kind: "vehicle", item_name: booking.tally_item_name || booking.vehicle_model, quantity: 1, booking_amount: toAmount(bikePrice), allocated_batch_no: booking.batch_no },
    ...accessoryLines
  ].map(line => {
    const unmappedColour = line.kind === "vehicle" && booking.model_mapped && !booking.tally_item_name;
    const master = unmappedColour ? undefined : masters.get(stockKey(line.item_name));
    if (unmappedColour) issues.push("No Tally item is mapped for " + line.item_name + " in " + booking.colour);
    else if (!master) issues.push("Stock item not synced: " + line.item_name);
    else if (master.batchwise_enabled == null) issues.push("Batch setting unknown: " + line.item_name);
    if (line.kind === "vehicle" && master?.batchwise_enabled === true && !line.allocated_batch_no) {
      issues.push("Allocated vehicle batch number is missing");
    }
    if (line.kind === "accessory" && master?.batchwise_enabled === true) {
      issues.push("Accountant must select batch for accessory: " + line.item_name);
    }
    return {
      ...line,
      tally_stock_item: master?.item_name ?? null,
      unit: master?.unit ?? null,
      batchwise_enabled: master?.batchwise_enabled ?? null,
      godown_name: booking.tally_godown ?? null
    };
  });

  let chargesTotal = 0;
  const charges = CHARGE_TYPES.map(chargeType => {
    const amount = toPaise(snapshot[chargeType], chargeType, { optional: true });
    chargesTotal += amount;
    const configured = chargeMappings.get(chargeType);
    const ledgerName = configured?.is_active ? configured.ledger_name : null;
    const ledger = ledgerName ? ledgers.get(stockKey(ledgerName)) : null;
    if (amount > 0 && !ledger) issues.push("Missing or unsynced charge ledger: " + chargeType);
    return { charge_type: chargeType, booking_amount: toAmount(amount), ledger_name: ledger?.ledger_name ?? null };
  });
  if (compulsory > 0) issues.push("Compulsory accessories require an item-wise stock breakdown");

  const total = bikePrice + optionalTotal + compulsory + chargesTotal;
  if (total !== gross) issues.push("Booking price breakdown does not reconcile with booking total");
  if (snapshot.total != null && toPaise(snapshot.total, "snapshot.total") !== gross) {
    issues.push("Stored price snapshot total does not match booking total");
  }
  const customer = ledgers.get(stockKey(booking.customer_name));
  if (!customer) issues.push("Customer ledger is not synced: " + booking.customer_name);
  if (!mapping?.sales_ledger || !ledgers.has(stockKey(mapping.sales_ledger))) issues.push("Sales ledger mapping is missing or unsynced");
  if (!booking.tally_godown || !godownExists) issues.push("Branch Tally godown is missing or unsynced");
  if (booking.payment_due_at && Date.parse(booking.payment_due_at) <= Date.now() &&
      booking.allocation_status === "allocated") issues.push("Allocation payment deadline has passed");

  return {
    booking_id: booking.id, company_id: booking.company_id, branch_id: booking.branch_id,
    stage: booking.stage, allocation_status: booking.allocation_status,
    customer: { id: booking.customer_id, name: booking.customer_name, tally_ledger: customer?.ledger_name ?? null },
    vehicle: {
      model: booking.vehicle_model, colour: booking.colour,
      chassis_no: booking.chassis_no, key_no: booking.key_no,
      engine_no: booking.engine_no, battery_no: booking.battery_no,
      batch_no: booking.batch_no, allocated_at: booking.allocated_at
    },
    stock_lines: stockLines, ledger_charges: charges,
    sales_ledger: mapping?.sales_ledger ?? null,
    amounts: {
      ex_showroom: toAmount(originalPrice), central_subsidy: toAmount(subsidy),
      discount: toAmount(discount), final_ex_showroom: toAmount(bikePrice),
      optional_accessories: toAmount(optionalTotal), compulsory_accessories: toAmount(compulsory),
      other_charges: toAmount(chargesTotal), computed_total: toAmount(total),
      booking_total: toAmount(gross)
    },
    issues, accounting_review_required: true,
    // A read-only preview never authorizes accounting or stock movements.
    posting_ready: false
  };
}
