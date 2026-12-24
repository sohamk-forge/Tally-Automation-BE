import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseStockBatches, fetchStockBatches, replaceStockBatches, listStockBatches } from "../../src/services/stockBatches.js";
import { getStockBatchesXML } from "../../src/services/xmlBuilder.js";

const fixture = readFileSync(new URL("../fixtures/stock-batches-response.xml", import.meta.url), "utf8");
const reply = (inner) => `<ENVELOPE><BODY><DATA><COLLECTION>${inner}</COLLECTION></DATA></BODY></ENVELOPE>`;
const batch = (name, qty, item = "Bike", godown = "Main Location") =>
  `<BATCH><PARENT>${item}</PARENT><GODOWNNAME>${godown}</GODOWNNAME><BATCHNAME>${name}</BATCHNAME><CLOSINGBALANCE>${qty}</CLOSINGBALANCE></BATCH>`;
const fakeClient = () => {
  const calls = [];
  return { calls, query: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; } };
};

test("request asks for one item's batches and escapes names", () => {
  const xml = getStockBatchesXML("A & B Co", "Nut & Bolt");
  assert.match(xml, /<TYPE>Batch<\/TYPE>/);
  assert.match(xml, /<CHILDOF>.*Nut &amp; Bolt.*<\/CHILDOF>/);
  assert.match(xml, /<SVCURRENTCOMPANY>A &amp; B Co<\/SVCURRENTCOMPANY>/);
});
test("parses a real Tally reply", () => {
  const rows = parseStockBatches(fixture);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { item_name: "Iphone 16 Pro", godown_name: "Main Location", batch_no: "122", quantity: 1, unit: "nos" });
});
test("keeps leading zeros and reads a single record", () => {
  assert.equal(parseStockBatches(reply(batch("0042", " 2 Nos")))[0].batch_no, "0042");
});
test("reads negative and comma quantities", () => {
  const rows = parseStockBatches(reply(batch("A", "-2 Nos") + batch("B", "1,250 Nos")));
  assert.deepEqual(rows.map((r) => r.quantity), [-2, 1250]);
});
test("skips rows without an item or batch name", () => {
  assert.deepEqual(parseStockBatches(reply(batch("", "1 Nos") + batch("A", "1 Nos", ""))), []);
});
test("empty collection is valid, a missing one is not", () => {
  assert.deepEqual(parseStockBatches(reply("   ")), []);
  assert.equal(parseStockBatches("<RESPONSE>Unknown Request</RESPONSE>"), null);
});
test("fetches every item and fails as a whole on a bad reply", async () => {
  const rows = await fetchStockBatches(async (xml) => reply(batch("B1", "1 Nos", xml.includes("Scooter") ? "Scooter" : "Bike")), "Co", ["Bike", "Scooter"]);
  assert.deepEqual(rows.map((r) => r.item_name), ["Bike", "Scooter"]);
  await assert.rejects(fetchStockBatches(async () => "<RESPONSE/>", "Co", ["Bike"]), /batch stock.*Bike/i);
});
test("replaces only this company's rows", async () => {
  const client = fakeClient();
  const n = await replaceStockBatches(client, 7, [{ item_name: "Bike", godown_name: "Main", batch_no: "A", quantity: 1, unit: "Nos" }]);
  assert.equal(n, 1);
  assert.match(client.calls[0].sql, /DELETE FROM app_test\.stock_batches WHERE company_id = \$1/);
  assert.deepEqual(client.calls[0].params, [7]);
  assert.deepEqual(client.calls[1].params, [7, "Bike", "Main", "A", 1, "Nos"]);
});
test("no rows object changes nothing", async () => {
  const client = fakeClient();
  await assert.rejects(replaceStockBatches(client, 7, null), /batch stock/i);
  assert.equal(client.calls.length, 0);
});
test("lists a company's positive batches with numeric quantities", async () => {
  const calls = [];
  const db = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: [{ item_name: "Bike", godown_name: "Main", batch_no: "A", quantity: "2.0000", unit: "Nos" }] }; } };
  const out = await listStockBatches(db, 7);
  assert.equal(out[0].quantity, 2);
  assert.match(calls[0].sql, /company_id = \$1/);
  assert.match(calls[0].sql, /quantity > 0/);
  assert.deepEqual(calls[0].params, [7]);
});
