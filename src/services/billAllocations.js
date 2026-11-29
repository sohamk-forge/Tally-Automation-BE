// Bill-wise allocation of a Receipt pushed to Tally.
// Pure validation: no DB, no I/O. Amounts are compared in paise (integers)
// so float drift (0.1 + 0.2) never decides whether a receipt balances.

export const BILL_TYPES = ["Agst Ref", "New Ref", "Advance", "On Account"];


const toPaise = (x) => Math.round(Number(x) * 100);

export function validateBillAllocations(allocs, receiptAmount) {
  if (allocs == null || (Array.isArray(allocs) && allocs.length === 0)) {
    return { ok: true, allocations: [] };
  }
  if (!Array.isArray(allocs)) {
    return { ok: false, error: "Bill allocations must be a list" };
  }

  const allocations = [];
  const seenAgstRefs = new Set();
  let totalPaise = 0;

  for (let i = 0; i < allocs.length; i++) {
    const line = allocs[i] || {};
    const row = `Bill allocation ${i + 1}`;

    if (!BILL_TYPES.includes(line.type)) {
      return { ok: false, error: `${row}: type must be one of ${BILL_TYPES.join(", ")}` };
    }

    const amount = Number(line.amount);
    if (line.amount === null || line.amount === "" || !Number.isFinite(amount)) {
      return { ok: false, error: `${row}: amount must be a number` };
    }
    const paise = toPaise(amount);
    if (paise <= 0) {
      return { ok: false, error: `${row}: amount must be greater than zero` };
    }
    totalPaise += paise;

    if (line.type === "On Account") {
      allocations.push({ type: line.type, amount: paise / 100 });
      continue;
    }

    const name = typeof line.name === "string" ? line.name.trim() : "";
    if (!name) {
      return { ok: false, error: `${row}: ${line.type} needs a bill name` };
    }
    if (line.type === "Agst Ref") {
      if (seenAgstRefs.has(name)) {
        return { ok: false, error: `${row}: bill ${name} is allocated more than once` };
      }
      seenAgstRefs.add(name);
    }
    allocations.push({ type: line.type, name, amount: paise / 100 });
  }

  const receiptPaise = toPaise(receiptAmount);
  if (totalPaise !== receiptPaise) {
    return {
      ok: false,
      error: `Bill allocations total ${(totalPaise / 100).toFixed(2)} must equal the receipt amount ${(receiptPaise / 100).toFixed(2)}`,
    };
  }

  return { ok: true, allocations };
}
