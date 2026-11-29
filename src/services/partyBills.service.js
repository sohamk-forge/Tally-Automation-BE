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
 * Write ISBILLWISEON into app_test.ledgers.is_billwise for one company, on the
 * caller's client/transaction. flags: [{ name, guid, masterId, isBillwise }].
 * Rows matching (company_id, name) are updated. A name with no row yet gets a
 * minimal row, but only when it has a real Tally GUID (the key the /ledgers
 * sync matches on) not already used by another row.
 */
export async function writeLedgerBillwiseFlags(client, companyId, company, flags) {
  const CHUNK = 1000;
  let updated = 0, inserted = 0;
  for (let i = 0; i < flags.length; i += CHUNK) {
    const chunk = JSON.stringify(
      flags.slice(i, i + CHUNK).map((f) => ({
        name: f.name,
        guid: f.guid || null,
        master_id: f.masterId ? String(f.masterId) : null,
        is_billwise: !!f.isBillwise,
      })),
    );
    const up = await client.query(
      `UPDATE app_test.ledgers l
          SET is_billwise = x.is_billwise, updated_at = NOW()
         FROM jsonb_to_recordset($1::jsonb) AS x(name text, guid text, master_id text, is_billwise boolean)
        WHERE l.company_id = $2 AND l.name = x.name AND l.is_billwise IS DISTINCT FROM x.is_billwise`,
      [chunk, companyId],
    );
    const ins = await client.query(
      `INSERT INTO app_test.ledgers (company_id, company_name, name, guid, master_id, is_billwise, created_at, updated_at)
       SELECT DISTINCT ON (x.name) $2::int, $3::text, x.name, x.guid, x.master_id::bigint, x.is_billwise, NOW(), NOW()
         FROM jsonb_to_recordset($1::jsonb) AS x(name text, guid text, master_id text, is_billwise boolean)
        WHERE x.guid IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM app_test.ledgers l WHERE l.company_id = $2 AND l.name = x.name)
          AND NOT EXISTS (SELECT 1 FROM app_test.ledgers l WHERE l.guid = x.guid)`,
      [chunk, companyId, company],
    );
    updated += up.rowCount;
    inserted += ins.rowCount;
  }
  return { updated, inserted };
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
