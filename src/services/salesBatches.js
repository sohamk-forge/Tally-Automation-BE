import { normalizeStockName, preparePurchaseBatchLines } from "./purchaseBatches.js";

// Sales input calls quantity either "quantity" or "qty". Sales historically
// accepts signed line amounts, but batch allocations are positive outwards.
// The stock setting and its unit come from the synchronized master.
export function prepareSalesBatchLines(lines, stockMasters, invoiceGodown) {
  const settings = new Map();
  const normalized = lines.map((item, index) => {
    const name = item.item_name || item.stock_name || item.name || "";
    const key = normalizeStockName(name);
    const master = stockMasters.get(key);
    const enabled = master?.batchwise_enabled;
    settings.set(key, enabled);
    if (enabled !== true) return item.stock_name && !item.item_name && !item.name
      ? { ...item, item_name: name } : item;

    const qty = item.quantity ?? item.qty;
    const rawAmount = item.amount;
    const validAmount = typeof rawAmount === "number" ||
      (typeof rawAmount === "string" && rawAmount.trim() !== "");
    const amount = validAmount ? Math.abs(Number(rawAmount)) : rawAmount;
    const unit = String(master.unit || "").trim();
    if (!unit) {
      throw new Error("Line " + (index + 1) + " (" + name + "): Sync the stock item's unit");
    }
    return { ...item, item_name: name, qty, quantity: qty, amount, unit };
  });
  // Same per-line quantity and paise totals as purchase; a batch-enabled
  // sale must identify actual batches and the godowns being issued from.
  return preparePurchaseBatchLines(normalized, settings, invoiceGodown);
}

export { normalizeStockName };
