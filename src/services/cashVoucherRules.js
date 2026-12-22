// Cash voucher (payment or receipt): the pure parts (draft checks, status, Tally ledger tweaks).
// No database here so the rules can be tested on their own.

export const CASH_LEDGER = "Cash";
export const VOUCHER_TYPES = ["payment", "receipt"];
const MAX_LINES = 100;
const AMOUNT = /^\d{1,13}(\.\d{1,2})?$/;

// Returns { ok, lines, narration } with tidied values, or { ok: false, message }.
export function validateDraft({ type, lines, narration } = {}) {
  const bad = (message) => ({ ok: false, message });
  if (!VOUCHER_TYPES.includes(type)) return bad("Choose Payment or Receipt");
  if (!Array.isArray(lines)) return bad("lines must be a list");
  if (lines.length > MAX_LINES) return bad(`A voucher can hold at most ${MAX_LINES} entries`);

  const clean = [];
  for (const [i, line] of lines.entries()) {
    const ledger = String(line?.ledger ?? "").trim();
    const amount = String(line?.amount ?? "").trim();
    const details = String(line?.details ?? "").trim();
    if (!ledger || ledger.length > 200) return bad(`Entry ${i + 1}: enter the ledger`);
    if (!AMOUNT.test(amount) || !(Number(amount) > 0)) return bad(`Entry ${i + 1}: enter an amount greater than 0`);
    if (details.length > 500) return bad(`Entry ${i + 1}: details are too long`);
    clean.push({ ledger, amount: Number(amount).toFixed(2), details });
  }
  return { ok: true, type, lines: clean, narration: String(narration ?? "").trim().slice(0, 1000) };
}

// rows: the live (not cancelled) contra_vouchers rows of one cash voucher.
export function voucherState(rows) {
  const state = (status, voucherNumber = null, error = null) => ({ status, voucherNumber, error });
  if (!rows.length) return state("draft");
  if (rows.every((r) => r.status === "SUCCESS")) {
    return state("pushed", rows.find((r) => r.voucher_number)?.voucher_number || null);
  }
  if (rows.every((r) => r.status === "FAILED")) {
    return state("failed", null, rows[0].err_message || rows[0].tally_response || "Tally rejected the voucher");
  }
  return state("sending");
}

// A cash ledger has no bank details in Tally.
export const withoutBankAllocations = (ledgers) =>
  ledgers.map(({ bank_allocation, bank_allocations, ...ledger }) => ledger);
