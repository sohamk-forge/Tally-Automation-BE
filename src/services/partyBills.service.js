// Outstanding bills of debtor ledgers, synced from Tally into app_test.party_bills.
// Used to offer bill-wise allocation on Receipts pushed from bank statements.

import { getOutstandingBillsXML } from "./xmlBuilder.js";
import { parseTallyAmount } from "../utils/tallyAmount.js";

/** Tags whose text must stay exact (a bill "0012" would otherwise become the number 12). */
export const BILL_TEXT_TAGS = ["NAME", "PARENT", "BILLDATE", "BILLDUE"];

const text = (value) => {
  if (Array.isArray(value)) value = value[0];
  if (value && typeof value === "object") value = value["#text"] ?? value._ ?? "";
  if (value === null || value === undefined) return "";
  return String(value).trim();
};

/** Tally's ISBILLWISEON value ("Yes"/"No", possibly in {_:…} / {"#text":…} form) -> boolean. */
export const isBillwiseOn = (value) => text(value).toLowerCase() === "yes";

/** Tally YYYYMMDD -> YYYY-MM-DD; anything else -> null. */
const isoDate = (value) => {
  const s = text(value);
  return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null;
};

/**
 * Rows from a parsed OutstandingBills collection response. Bills with a zero
 * closing balance are settled and dropped; pending_amount is the absolute
 * closing balance.
 */
export function parseBillsResponse(parsed) {
  const raw = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.BILL;
  if (!raw) return [];
  const bills = Array.isArray(raw) ? raw : [raw];

  const rows = [];
  for (const b of bills) {
    if (!b || typeof b !== "object") continue;
    const bill_name = text(b.NAME);
    const party_ledger_name = text(b.PARENT);
    const closing = parseTallyAmount(b.CLOSINGBALANCE);
    if (!bill_name || !party_ledger_name || closing === 0) continue;
    rows.push({
      party_ledger_name,
      bill_name,
      bill_date: isoDate(b.BILLDATE),
      due_date: isoDate(b.BILLDUE),
      opening_amount: Math.abs(parseTallyAmount(b.OPENINGBALANCE)),
      pending_amount: Math.abs(closing),
    });
  }
  return rows;
}

/**
 * Why a bills response must not replace the stored bills, or null when it is
 * usable. A sync deletes before inserting, so anything that is not a real
 * collection answer (an error, STATUS 0, no ENVELOPE/BODY/DATA) must be refused
 * rather than read as "no bills".
 */
export function billsResponseError(responseXML, parsed) {
  if (!responseXML || responseXML.includes("<ERRORMSG>") || responseXML.includes("Unknown Request")) {
    return "Tally returned an error for the outstanding bills request";
  }
  if (/<STATUS>\s*0\s*<\/STATUS>/.test(responseXML)) {
    return "Tally returned an error (STATUS 0) for the outstanding bills request";
  }
  const data = parsed?.ENVELOPE?.BODY?.DATA;
  if (data === undefined || data === null) {
    return "Tally's outstanding bills response has no ENVELOPE/BODY/DATA; stored bills were left unchanged";
  }
  return null;
}

/**
 * Fetch outstanding bills from Tally and replace the stored ones, in one
 * transaction: all of the company's bills, or only ledgerName's when given.
 */
export async function syncPartyBills(companyId, company, userId, ledgerName) {
  // Imported here so the parser above can be unit-tested without a DB or connector.
  const { default: pool } = await import("../db/index.js");
  const { sendToTallyViaConnector } = await import("./connectorSync.service.js");
  const { parseXMLKeepText } = await import("./parser.js");

  // Taken before the read: a receipt pushed while Tally answers must not look
  // older than this sync (countsAsOwnPush compares updated_at with synced_at).
  const syncedAt = new Date();
  const responseXML = await sendToTallyViaConnector(
    companyId,
    getOutstandingBillsXML(company, ledgerName),
    "sync",
    userId,
  );
  const parsed = responseXML ? parseXMLKeepText(responseXML, BILL_TEXT_TAGS) : undefined;
  const error = billsResponseError(responseXML, parsed);
  if (error) throw new Error(error);

  // One row per (party, bill): the table's unique key.
  const byKey = new Map();
  for (const r of parseBillsResponse(parsed)) {
    byKey.set(`${r.party_ledger_name}\u0000${r.bill_name}`, r);
  }
  const rows = [...byKey.values()];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (ledgerName) {
      await client.query(
        "DELETE FROM app_test.party_bills WHERE company_id = $1 AND party_ledger_name = $2",
        [companyId, ledgerName],
      );
    } else {
      await client.query("DELETE FROM app_test.party_bills WHERE company_id = $1", [companyId]);
    }
    for (const r of rows) {
      await client.query(
        `INSERT INTO app_test.party_bills
           (company_id, party_ledger_name, bill_name, bill_date, due_date, opening_amount, pending_amount, synced_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [companyId, r.party_ledger_name, r.bill_name, r.bill_date, r.due_date, r.opening_amount, r.pending_amount, syncedAt],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { count: rows.length };
}

/* ── Pending bills shown on the receipt screen ─────────────────────────── */

/**
 * contra_vouchers statuses of our own receipts that settle bills:
 * - QUEUED (PENDING = waiting for the push worker, PENDING_CONNECTOR = sent,
 *   awaiting confirmation) are not in Tally yet, so no bills sync can include
 *   them: they always count, however old.
 * - PUSHED (SUCCESS) is in Tally, so it is already in any bills sync taken
 *   after it: it counts only when updated after the last sync.
 * FAILED / CANCELLED / WAITING_LEDGER / DUPLICATE_FOUND / SPLIT never count.
 */
export const OWN_QUEUED_STATUSES = ["PENDING", "PENDING_CONNECTOR"];
export const OWN_PUSHED_STATUSES = ["SUCCESS"];
export const OWN_PUSH_STATUSES = [...OWN_QUEUED_STATUSES, ...OWN_PUSHED_STATUSES];

/** Whether a contra_vouchers row's allocations still need deducting from synced bills. */
export function countsAsOwnPush({ status, updated_at }, syncedAt) {
  if (OWN_QUEUED_STATUSES.includes(status)) return true;
  if (OWN_PUSHED_STATUSES.includes(status)) {
    return new Date(updated_at).getTime() > new Date(syncedAt).getTime();
  }
  return false;
}

const toCents = (n) => Math.round(Number(n) * 100);

/**
 * Agst Ref lines ({name, amount}) out of a list of bill_allocations arrays.
 * New Ref / Advance / On Account lines don't settle an existing bill.
 */
export function agstRefLines(allocationArrays) {
  const out = [];
  for (const allocs of allocationArrays || []) {
    if (!Array.isArray(allocs)) continue;
    for (const line of allocs) {
      if (line?.type !== "Agst Ref" || !line.name) continue;
      const amount = Number(line.amount);
      if (!Number.isFinite(amount)) continue;
      out.push({ name: String(line.name), amount });
    }
  }
  return out;
}

/**
 * Bills with our own not-yet-synced Agst Ref amounts subtracted by bill name.
 * Pushes for unknown bills are ignored; a bill never goes below 0 and is kept
 * at 0 rather than dropped. Pure: returns new objects.
 */
export function applyOwnPushes(bills, pushedAllocs) {
  const pushedCents = new Map();
  for (const p of pushedAllocs || []) {
    pushedCents.set(p.name, (pushedCents.get(p.name) || 0) + toCents(p.amount));
  }
  return (bills || []).map((b) => {
    const minus = pushedCents.get(b.bill_name);
    if (!minus) return { ...b };
    return { ...b, pending_amount: Math.max(0, toCents(b.pending_amount) - minus) / 100 };
  });
}

/**
 * Pending bills of one party ledger: last synced balances minus Agst Ref
 * amounts we queued/pushed after that sync. Sorted by bill_date ascending.
 */
export async function getPendingBills(companyId, ledgerName) {
  const { default: pool } = await import("../db/index.js");

  const flag = await pool.query(
    `SELECT COALESCE(bool_or(is_billwise), false) AS is_billwise
       FROM app_test.all_ledger_details
      WHERE company_id = $1 AND ledger_name = $2`,
    [companyId, ledgerName],
  );
  const is_billwise = flag.rows[0]?.is_billwise === true;

  const { rows } = await pool.query(
    `SELECT bill_name,
            to_char(bill_date, 'YYYY-MM-DD') AS bill_date,
            to_char(due_date, 'YYYY-MM-DD') AS due_date,
            pending_amount,
            synced_at
       FROM app_test.party_bills
      WHERE company_id = $1 AND party_ledger_name = $2
      ORDER BY bill_date ASC NULLS LAST, bill_name ASC`,
    [companyId, ledgerName],
  );
  if (rows.length === 0) return { is_billwise, synced_at: null, bills: [] };

  const syncedAt = rows.reduce(
    (min, r) => (min === null || new Date(r.synced_at) < min ? new Date(r.synced_at) : min),
    null,
  );

  const pushes = await pool.query(
    `SELECT bill_allocations
       FROM app_test.contra_vouchers
      WHERE company_id = $1
        AND party_ledger = $2
        AND bill_allocations IS NOT NULL
        -- same rule as countsAsOwnPush: queued always, pushed only after the sync
        AND (status = ANY($3::text[])
             OR (status = ANY($4::text[]) AND updated_at > $5))`,
    [companyId, ledgerName, OWN_QUEUED_STATUSES, OWN_PUSHED_STATUSES, syncedAt],
  );

  const bills = applyOwnPushes(
    rows.map((r) => ({
      bill_name: r.bill_name,
      bill_date: r.bill_date,
      due_date: r.due_date,
      pending_amount: Number(r.pending_amount),
    })),
    agstRefLines(pushes.rows.map((r) => r.bill_allocations)),
  );

  return { is_billwise, synced_at: syncedAt.toISOString(), bills };
}
