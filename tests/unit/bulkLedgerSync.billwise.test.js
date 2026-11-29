import { describe, it, expect } from "vitest";
import { bulkSyncLedgers } from "../../src/services/bulkLedgerSync.service.js";

const GUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-00000001";

// Records every query; the first SELECT returns `existing` as the company's snapshot.
const fakeClient = (existing) => {
  const queries = [];
  return {
    queries,
    query: async (sql, params) => {
      queries.push({ sql, params });
      return /^\s*SELECT/.test(sql) ? { rows: existing.map((r) => ({ ...r })) } : { rows: [], rowCount: 0 };
    },
  };
};

const deps = {
  REAL_TALLY_GUID_PATTERN: /^[0-9a-f-]{36}-\d+$/i,
  tallyCompanyGuidPrefix: () => null,
  resolvePrimaryGroup: () => null,
};

const record = (over = {}) => {
  const data = {
    company_id: 1, company_name: "Acme", ledger_name: "ABC Traders", parent_group: "Sundry Debtors",
    opening_balance: 0, closing_balance: 0, opening_balance_type: null, closing_balance_type: null,
    is_billwise: true,
    ...over.data,
  };
  return {
    ledgerName: "ABC Traders", originalGuid: GUID, guid: GUID, masterId: "10", alterId: "5",
    parentGroup: "Sundry Debtors", openingBalance: 0, closingBalance: 0,
    openingBalanceType: null, closingBalanceType: null, isBillwise: data.is_billwise,
    ...over, data,
  };
};

const writes = (client) => client.queries.slice(1).map((q) => ({ sql: q.sql, rows: JSON.parse(q.params[0]) }));

describe("bulkSyncLedgers is_billwise", () => {
  it("writes is_billwise on new rows", async () => {
    const client = fakeClient([]);
    await bulkSyncLedgers(client, 1, [record()], null, deps);
    const [ins] = writes(client);
    expect(ins.sql).toMatch(/INSERT INTO app_test\.all_ledger_details \([^)]*is_billwise/);
    expect(ins.rows[0].is_billwise).toBe(true);
  });

  it("updates is_billwise even when the master's alter_id is not newer", async () => {
    const client = fakeClient([{
      id: 7, guid: GUID, master_id: "10", alter_id: 5, ledger_name: "ABC Traders", primary_group: null,
      opening_balance: 0, closing_balance: 0, opening_balance_type: null, closing_balance_type: null,
      is_billwise: false,
    }]);
    const out = await bulkSyncLedgers(client, 1, [record()], null, deps);
    expect(out.counts.ignored).toBe(1);
    expect(client.queries[0].sql).toContain("is_billwise");
    const [upd] = writes(client);
    expect(upd.sql).toMatch(/UPDATE app_test\.all_ledger_details/);
    expect(upd.rows).toEqual([{ id: 7, is_billwise: true }]);
  });

  it("writes nothing when an ignored ledger's flag is unchanged", async () => {
    const client = fakeClient([{
      id: 7, guid: GUID, master_id: "10", alter_id: 5, ledger_name: "ABC Traders", primary_group: null,
      opening_balance: 0, closing_balance: 0, opening_balance_type: null, closing_balance_type: null,
      is_billwise: true,
    }]);
    await bulkSyncLedgers(client, 1, [record()], null, deps);
    expect(writes(client)).toEqual([]);
  });
});
