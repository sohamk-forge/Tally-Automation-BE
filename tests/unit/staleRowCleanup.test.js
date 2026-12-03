import { describe, it, expect, vi } from "vitest";
import { deleteRowsMissingFromTally } from "../../src/services/staleRowCleanup.js";

const makeClient = (rows = []) => ({
  query: vi.fn(async () => ({ rowCount: rows.length, rows })),
});

describe("deleteRowsMissingFromTally", () => {
  it("deletes rows for the company whose guid and master id were not returned", async () => {
    const client = makeClient([{ ledger_name: "S.E.S" }]);
    const out = await deleteRowsMissingFromTally(client, "app_test.bank_accounts", 7, ["g1", "g2", "g1"], [11, null]);

    expect(out).toEqual({ deleted: 1, skipped: false, removed: ["S.E.S"] });
    const [sql, params] = client.query.mock.calls[0];
    expect(sql).toMatch(/DELETE FROM app_test\.bank_accounts/);
    expect(sql).toMatch(/company_id = \$1/);
    expect(params).toEqual([7, ["g1", "g2"], ["11"]]);
  });

  it("does nothing when Tally returned no ledgers (failed or empty export)", async () => {
    const client = makeClient();
    const out = await deleteRowsMissingFromTally(client, "app_test.bank_accounts", 7, [], []);
    expect(out.skipped).toBe(true);
    expect(client.query).not.toHaveBeenCalled();
  });

  it("does nothing without a company id", async () => {
    const client = makeClient();
    const out = await deleteRowsMissingFromTally(client, "app_test.bank_accounts", null, ["g1"], []);
    expect(out.skipped).toBe(true);
    expect(client.query).not.toHaveBeenCalled();
  });

  it("refuses tables it was not written for", async () => {
    const client = makeClient();
    await expect(
      deleteRowsMissingFromTally(client, "app_test.all_ledger_details", 7, ["g1"], [])
    ).rejects.toThrow(/not allowed/);
  });
});
