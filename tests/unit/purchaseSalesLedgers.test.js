import { describe, it, expect, vi } from "vitest";
import { syncPurchaseSalesFromLedgers, ledgerTypeOf } from "../../src/services/purchaseSalesLedgers.service.js";

// Fake pg client: answers by matching the SQL text.
const makeClient = ({ live = 3, ledgers = [], existing = [], removed = [] } = {}) => {
  const calls = [];
  const query = vi.fn(async (sql, params) => {
    calls.push({ sql, params });
    if (/count\(\*\)/.test(sql)) return { rows: [{ n: live }] };
    if (/FROM app_test\.all_ledger_details/.test(sql)) return { rows: ledgers };
    if (/^\s*SELECT id FROM app_test\.company_purchase_sales_ledgers/.test(sql))
      return { rows: existing.includes(params[1]) ? [{ id: 9 }] : [] };
    if (/DELETE FROM/.test(sql)) return { rowCount: removed.length, rows: removed.map((n) => ({ ledger_name: n })) };
    return { rows: [], rowCount: 1 };
  });
  return { query, calls };
};

describe("syncPurchaseSalesFromLedgers", () => {
  it("returns null when all_ledger_details has no live ledgers, so the route asks Tally", async () => {
    const c = makeClient({ live: 0 });
    expect(await syncPurchaseSalesFromLedgers(c, 22)).toBeNull();
    expect(c.calls).toHaveLength(1);
  });

  it("only reads non-deleted ledgers directly under Purchase/Sales Accounts", async () => {
    const c = makeClient();
    await syncPurchaseSalesFromLedgers(c, 22);
    const read = c.calls[1];
    expect(read.sql).toMatch(/deleted_at IS NULL/);
    expect(read.params).toEqual([22, ["purchase accounts", "sales accounts"]]);
  });

  it("updates existing rows, inserts new ones, and removes rows Tally no longer has", async () => {
    const c = makeClient({
      ledgers: [
        { ledger_name: "GST Purchase", parent_group: "Purchase Accounts" },
        { ledger_name: "Spares Sales", parent_group: "Sales Accounts" },
      ],
      existing: ["GST Purchase"],
      removed: ["Purchase -Temp"],
    });
    const out = await syncPurchaseSalesFromLedgers(c, 22);
    expect(out).toMatchObject({ inserted: 1, updated: 1, total: 2, removed: 1, removedNames: ["Purchase -Temp"] });

    const update = c.calls.find((x) => /^\s*UPDATE/.test(x.sql));
    expect(update.params).toEqual(["Purchase Accounts", "PURCHASE", 9]);
    const insert = c.calls.find((x) => /INSERT INTO/.test(x.sql));
    expect(insert.params).toEqual([22, "Spares Sales", "Sales Accounts", "SALES"]);
    const del = c.calls.find((x) => /DELETE FROM/.test(x.sql));
    expect(del.params).toEqual([22, ["GST Purchase", "Spares Sales"]]);
  });

  it("classifies ledger type the same way as before", () => {
    expect(ledgerTypeOf("Purchase Accounts")).toBe("PURCHASE");
    expect(ledgerTypeOf("sales accounts")).toBe("SALES");
    expect(ledgerTypeOf("Sundry Debtors")).toBeNull();
  });
});
