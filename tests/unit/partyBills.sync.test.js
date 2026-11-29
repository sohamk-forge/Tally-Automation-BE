import { describe, it, expect, vi, beforeEach } from "vitest";

const queries = [];
const client = {
  query: vi.fn(async (sql, params) => { queries.push({ sql, params }); return { rows: [] }; }),
  release: vi.fn(),
};
vi.mock("../../src/db/index.js", () => ({ default: { connect: async () => client } }));

const sendToTallyViaConnector = vi.fn();
vi.mock("../../src/services/connectorSync.service.js", () => ({
  sendToTallyViaConnector: (...a) => sendToTallyViaConnector(...a),
}));

const { syncPartyBills } = await import("../../src/services/partyBills.service.js");

const BILLS_XML = `<ENVELOPE><BODY><DATA><COLLECTION>
  <BILL><NAME>INV-1</NAME><PARENT>ABC</PARENT><CLOSINGBALANCE>-100.00</CLOSINGBALANCE></BILL>
</COLLECTION></DATA></BODY></ENVELOPE>`;

beforeEach(() => {
  queries.length = 0;
  client.query.mockClear();
  sendToTallyViaConnector.mockReset();
});

describe("syncPartyBills", () => {
  it("stores synced_at as the time before the Tally read, not after", async () => {
    let readStartedAt;
    sendToTallyViaConnector.mockImplementation(async () => {
      readStartedAt = Date.now();
      await new Promise((r) => setTimeout(r, 30));
      return BILLS_XML;
    });
    await syncPartyBills(1, "Co", 2, "ABC");
    const insert = queries.find((q) => q.sql.includes("INSERT INTO app_test.party_bills"));
    expect(insert.sql).not.toContain("NOW()");
    const syncedAt = insert.params[7];
    expect(syncedAt).toBeInstanceOf(Date);
    expect(syncedAt.getTime()).toBeLessThanOrEqual(readStartedAt);
  });

  it("refuses to delete stored bills when Tally answers STATUS 0 or without DATA", async () => {
    for (const xml of [
      "<ENVELOPE><HEADER><STATUS>0</STATUS></HEADER><BODY><DATA></DATA></BODY></ENVELOPE>",
      "<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>",
    ]) {
      sendToTallyViaConnector.mockResolvedValueOnce(xml);
      await expect(syncPartyBills(1, "Co", 2)).rejects.toThrow();
    }
    expect(queries.some((q) => q.sql.includes("DELETE"))).toBe(false);
  });
});
