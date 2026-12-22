export const normalizeStockName = (name) =>
  String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// Missing and malformed values are deliberately not treated as "No".
export function parseBatchwiseFlag(value) {
  if (value && typeof value === "object") value = value["#text"];
  if (typeof value === "boolean") return value;
  const flag = String(value ?? "").trim().toLowerCase();
  if (flag === "yes" || flag === "true") return true;
  if (flag === "no" || flag === "false") return false;
  return null;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function numeric(value, label, { positive = false } = {}) {
  const n = (typeof value === "number" || (typeof value === "string" && value.trim()))
    ? Number(value) : NaN;
  if (!Number.isFinite(n) || (positive ? n <= 0 : n < 0)) {
    throw new Error(label + (positive ? " must be a positive number" : " must be a non-negative number"));
  }
  return n;
}

function cents(value, label) {
  const n = numeric(value, label);
  const rounded = Math.round(n * 100);
  if (!Number.isSafeInteger(rounded) || Math.abs(n * 100 - rounded) > 1e-6) {
    throw new Error(label + " must have at most two decimal places");
  }
  return rounded;
}

// The flag comes exclusively from the company's synced stock master, never
// from the client's batchwise_enabled value. Purchases may introduce new
// batches, so do not require the name to already exist in opening balances.
export function preparePurchaseBatchLines(lines, stockSettings, invoiceGodown) {
  return lines.map((item, index) => {
    const name = text(item.item_name || item.name);
    const label = "Line " + (index + 1) + " (" + name + ")";
    const enabled = stockSettings.get(normalizeStockName(name));
    if (enabled !== true && enabled !== false) {
      throw new Error(label + ": Batch setting unknown. Re-sync Stock Group Summary from Tally.");
    }
    const provided = item.batch_allocations;
    if (provided != null && !Array.isArray(provided)) {
      throw new Error(label + ": batch_allocations must be an array");
    }
    const batches = provided || [];
    if (!enabled) {
      if (batches.length) throw new Error(label + ": stock item is not batch-enabled");
      return { ...item, batchwise_enabled: false, batch_allocations: [] };
    }
    if (!batches.length) throw new Error(label + ": batch_allocations required for batch-enabled stock");
    const qty = numeric(item.qty, label + " qty", { positive: true });
    const total = cents(item.amount, label + " amount");
    if (!text(item.unit)) throw new Error(label + ": stock unit is required for batch allocations");
    let qtySum = 0;
    let amountSum = 0;
    const normalized = batches.map((batch, i) => {
      const prefix = label + " batch " + (i + 1);
      if (!batch || typeof batch !== "object" || Array.isArray(batch)) throw new Error(prefix + ": invalid batch");
      const batchName = text(batch.batch_no);
      const godown = text(batch.godown_name) || text(item.godown_name) || text(invoiceGodown);
      if (!batchName || !godown) throw new Error(prefix + ": batch_no and godown_name are required");
      const batchQty = numeric(batch.qty, prefix + " qty", { positive: true });
      const batchAmount = cents(batch.amount, prefix + " amount");
      qtySum += batchQty;
      amountSum += batchAmount;
      return { batch_no: batchName, godown_name: godown, qty: batchQty, amount: batchAmount / 100 };
    });
    // Only tolerate floating-point residue, not a meaningful quantity difference.
    if (Math.abs(qtySum - qty) > 1e-8) throw new Error(label + ": batch quantities must add up to line qty");
    if (!Number.isSafeInteger(amountSum) || amountSum !== total) throw new Error(label + ": batch amounts must add up to line amount");
    return { ...item, batchwise_enabled: true, batch_allocations: normalized };
  });
}
