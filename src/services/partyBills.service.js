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
 * Fetch outstanding bills from Tally and replace the stored ones, in one
 * transaction: all of the company's bills, or only ledgerName's when given.
 */
export async function syncPartyBills(companyId, company, userId, ledgerName) {
  // Imported here so the parser above can be unit-tested without a DB or connector.
  const { default: pool } = await import("../db/index.js");
  const { sendToTallyViaConnector } = await import("./connectorSync.service.js");
  const { parseXMLKeepText } = await import("./parser.js");

  const responseXML = await sendToTallyViaConnector(
    companyId,
    getOutstandingBillsXML(company, ledgerName),
    "sync",
    userId,
  );
  if (!responseXML || responseXML.includes("<ERRORMSG>") || responseXML.includes("Unknown Request")) {
    throw new Error("Tally returned an error for the outstanding bills request");
  }

  // One row per (party, bill): the table's unique key.
  const byKey = new Map();
  for (const r of parseBillsResponse(parseXMLKeepText(responseXML, BILL_TEXT_TAGS))) {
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
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
        [companyId, r.party_ledger_name, r.bill_name, r.bill_date, r.due_date, r.opening_amount, r.pending_amount],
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
