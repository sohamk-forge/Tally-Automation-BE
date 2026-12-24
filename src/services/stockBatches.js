// Batch-wise stock read from Tally, one request per batch-enabled stock item.
import { DB_SCHEMA } from "../config/db.js";
import { parseXMLKeepText } from "./parser.js";
import { getStockBatchesXML } from "./xmlBuilder.js";

// Kept as text so a batch number like "0042" does not become 42.
const TEXT_TAGS = ["PARENT", "GODOWNNAME", "BATCHNAME"];
const clean = (value) => String(value ?? "").replace(/&#4;/g, "").trim();

// null = Tally did not answer with a collection (error reply); [] = no batches.
export function parseStockBatches(xml) {
  const collection = parseXMLKeepText(xml, TEXT_TAGS)?.ENVELOPE?.BODY?.DATA?.COLLECTION;
  if (collection === undefined) return null;
  return [].concat(collection?.BATCH ?? []).flatMap((batch) => {
    const item_name = clean(batch.PARENT);
    const batch_no = clean(batch.BATCHNAME);
    if (!item_name || !batch_no) return [];
    // "-2 Nos", "1,250 Nos": number first, unit after it.
    const [, number = "0", unit = ""] = clean(batch.CLOSINGBALANCE).match(/^(-?[\d,.]+)\s*(.*)$/) || [];
    return [{
      item_name,
      godown_name: clean(batch.GODOWNNAME),
      batch_no,
      quantity: Number(number.replace(/,/g, "")) || 0,
      unit,
    }];
  });
}

// send(xml) returns Tally's reply. Any bad reply fails the whole fetch, so a
// partial result never replaces the stored stock.
export async function fetchStockBatches(send, company, itemNames) {
  const rows = [];
  for (const itemName of itemNames) {
    const parsed = parseStockBatches(await send(getStockBatchesXML(company, itemName)));
    if (!parsed) throw new Error(`Tally did not return batch stock for "${itemName}"`);
    rows.push(...parsed);
  }
  return rows;
}

// Call inside a transaction.
export async function replaceStockBatches(client, companyId, rows) {
  if (!Array.isArray(rows)) throw new Error("No batch stock to store");
  await client.query(`DELETE FROM ${DB_SCHEMA}.stock_batches WHERE company_id = $1`, [companyId]);
  for (const row of rows) {
    await client.query(
      `INSERT INTO ${DB_SCHEMA}.stock_batches (company_id, item_name, godown_name, batch_no, quantity, unit)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [companyId, row.item_name, row.godown_name, row.batch_no, row.quantity, row.unit]
    );
  }
  return rows.length;
}

// Batches that still hold stock, for the screens.
export async function listStockBatches(db, companyId) {
  const { rows } = await db.query(
    `SELECT item_name, godown_name, batch_no, quantity, unit
       FROM ${DB_SCHEMA}.stock_batches
      WHERE company_id = $1 AND quantity > 0
      ORDER BY item_name, godown_name, batch_no`,
    [companyId]
  );
  return rows.map((row) => ({ ...row, quantity: Number(row.quantity) }));
}
