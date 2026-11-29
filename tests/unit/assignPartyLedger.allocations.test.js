import { describe, it, expect, vi, beforeEach } from "vitest";

// Every side-effecting import of voucher.routes.js is mocked: no DB, no Redis,
// no Tally. db.query / client.query are answered by the handler below.
const h = vi.hoisted(() => ({ rows: {}, queries: [], clientQueries: [] }));

vi.mock("../../src/config/db.js", () => ({ DB_SCHEMA: "app_test" }));
vi.mock("../../src/db/index.js", () => {
  const answer = (sql, params) => {
    if (/SELECT id, split_parent_id/.test(sql)) {
      return { rows: Object.values(h.rows).filter(r => r.split_parent_id && params[0].includes(Number(r.id))) };
    }
    if (/WHERE split_parent_id = \$1/.test(sql)) {
      return { rows: Object.values(h.rows).filter(r => r.split_parent_id === params[0]).map(r => ({ id: r.id })) };
    }
    if (/SELECT amount FROM/.test(sql)) {
      const r = h.rows[String(params[0])];
      return { rows: r ? [{ amount: r.amount }] : [] };
    }
    if (/SELECT \* FROM .*contra_vouchers\s+WHERE id = ANY/s.test(sql)) {
      return { rows: params[0].map(id => h.rows[String(id)]).filter(Boolean) };
    }
    if (/UPDATE .*contra_vouchers/s.test(sql)) {
      const id = /WHERE id = \$6/.test(sql) ? params[5] : params[0];
      const r = h.rows[String(id)];
      return { rows: r ? [{ ...r }] : [] };
    }
    return { rows: [] };
  };
  const db = {
    query: vi.fn(async (sql, params) => { h.queries.push({ sql, params }); return answer(sql, params); }),
    connect: vi.fn(async () => ({
      query: vi.fn(async (sql, params) => { h.clientQueries.push({ sql, params }); return answer(sql, params || []); }),
      release: vi.fn(),
    })),
  };
  return { default: db };
});
vi.mock("../../src/queues/voucher.queue.js", () => ({
  voucherQueue: {},
  VOUCHER_JOB_OPTIONS: {},
  getVoucherJobId: vi.fn(),
  safeEnqueueVoucher: vi.fn(async () => ({ queued: true })),
}));
vi.mock("../../src/api/voucher.js", () => ({
  formatVoucherDate: vi.fn(),
  checkDuplicateFromDb: vi.fn(),
  validateBankMatchesLedger: vi.fn(),
}));
vi.mock("../../src/services/ledgerEmbedding.js", () => ({ suggestLedgersForGroupKeys: vi.fn() }));
vi.mock("../../src/services/statementExtraction.js", () => ({
  JOB_STATUS: {}, deriveFallbackGroupKey: vi.fn(), setJobStatus: vi.fn(), deleteJobs: vi.fn(), enqueueExtraction: vi.fn(),
}));
vi.mock("../../src/utils/resolveUserId.js", () => ({ resolveUserId: vi.fn(async () => "user-1") }));
vi.mock("../../src/middleware/companyAccess.middleware.js", () => ({
  assertCompanyRefs: vi.fn(),
  ownedCompaniesSql: (p) => `SELECT company_id FROM owned WHERE user_id = ${p}`,
  resolveOwnedCompanyByName: vi.fn(),
}));

const { assignPartyLedger } = await import("../../src/api/voucher.routes.js");
const { safeEnqueueVoucher } = await import("../../src/queues/voucher.queue.js");

const row = (id, amount, extra = {}) => ({
  id: String(id), amount, company_id: 1, bank_ledger: "HDFC", voucher_date: "2026-11-01",
  debit_credit: "CREDIT", status: "WAITING_LEDGER", split_parent_id: null, ...extra,
});
const partyUpdates = () => h.queries.filter(q => /UPDATE .*contra_vouchers\s+SET\s+party_ledger/s.test(q.sql));
const clubUpdates = () => h.clientQueries.filter(q => /club_group_id\s+= \$5/.test(q.sql));

beforeEach(() => {
  h.rows = {};
  h.queries = [];
  h.clientQueries = [];
  vi.mocked(safeEnqueueVoucher).mockClear();
});

describe("assignPartyLedger bill allocations", () => {
  it("stores valid allocations as JSON in the party-ledger UPDATE", async () => {
    h.rows["11"] = row(11, 10000);
    const allocs = [
      { type: "Agst Ref", name: "INV-101", amount: 2000 },
      { type: "Agst Ref", name: "INV-105", amount: 8000 },
    ];
    const { status, body } = await assignPartyLedger(
      [{ id: 11, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: allocs }], true, "user-1");

    expect(status).toBe(200);
    expect(body.queued).toEqual([11]);
    const [upd] = partyUpdates();
    expect(upd.sql).toMatch(/bill_allocations\s*=\s*\$8/);
    expect(JSON.parse(upd.params[7])).toEqual(allocs);
    expect(safeEnqueueVoucher).toHaveBeenCalledWith(11);
  });

  it("validates against the row amount in the DB, not anything in the request", async () => {
    h.rows["11"] = row(11, 10000);
    const { body } = await assignPartyLedger(
      [{ id: 11, party_ledger: "Acme", voucher_type: "receipt", amount: 9000,
         bill_allocations: [{ type: "On Account", amount: 9000 }] }], true, "user-1");
    expect(body.invalid[0].reason).toMatch(/must equal the receipt amount 10000\.00/);
  });

  it("sends a sum mismatch to invalid without updating or queueing it, others proceed", async () => {
    h.rows["11"] = row(11, 10000);
    h.rows["12"] = row(12, 500);
    const { status, body } = await assignPartyLedger([
      { id: 11, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: [{ type: "Agst Ref", name: "INV-101", amount: 9000 }] },
      { id: 12, party_ledger: "Beta", voucher_type: "receipt" },
    ], true, "user-1");

    expect(status).toBe(200);
    expect(body.invalid).toEqual([{ id: 11, reason: expect.stringMatching(/total 9000\.00 must equal the receipt amount 10000\.00/) }]);
    expect(body.queued).toEqual([12]);
    expect(partyUpdates().map(q => q.params[5])).toEqual([12]);
    expect(safeEnqueueVoucher).not.toHaveBeenCalledWith(11);
  });

  it("rejects allocations on a payment", async () => {
    h.rows["11"] = row(11, 10000, { debit_credit: "DEBIT" });
    const { status, body } = await assignPartyLedger(
      [{ id: 11, party_ledger: "Acme", voucher_type: "payment", bill_allocations: [{ type: "On Account", amount: 10000 }] }], true, "user-1");

    expect(status).toBe(400);
    expect(body.invalid).toEqual([{ id: 11, reason: "bill_allocations only allowed on receipts" }]);
    expect(partyUpdates()).toHaveLength(0);
  });

  it("stores null when no allocations (or an empty list) are sent", async () => {
    h.rows["11"] = row(11, 10000);
    h.rows["12"] = row(12, 10000);
    await assignPartyLedger([
      { id: 11, party_ledger: "Acme", voucher_type: "receipt" },
      { id: 12, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: [] },
    ], true, "user-1");

    const ups = partyUpdates();
    expect(ups).toHaveLength(2);
    for (const u of ups) expect(u.params[7]).toBeNull();
  });

  it("stores each split part's own allocations on its own row", async () => {
    h.rows["21"] = row(21, 4000, { split_parent_id: "20" });
    h.rows["22"] = row(22, 6000, { split_parent_id: "20" });
    const a21 = [{ type: "Agst Ref", name: "INV-101", amount: 4000 }];
    const a22 = [{ type: "Agst Ref", name: "INV-105", amount: 2500 }, { type: "On Account", amount: 3500 }];
    const { status, body } = await assignPartyLedger([
      { id: 21, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: a21 },
      { id: 22, party_ledger: "Beta", voucher_type: "receipt", bill_allocations: a22 },
    ], true, "user-1");

    expect(status).toBe(200);
    expect(body.queued).toEqual(["21", "22"]);
    const ups = clubUpdates();
    expect(ups.map(u => u.params[5])).toEqual(["21", "22"]);
    expect(JSON.parse(ups[0].params[6])).toEqual(a21);
    expect(JSON.parse(ups[1].params[6])).toEqual(a22);
  });

  it("stores null on a member that sent no allocations", async () => {
    h.rows["21"] = row(21, 4000, { split_parent_id: "20" });
    h.rows["22"] = row(22, 6000, { split_parent_id: "20" });
    await assignPartyLedger([
      { id: 21, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: [{ type: "On Account", amount: 4000 }] },
      { id: 22, party_ledger: "Acme", voucher_type: "receipt" },
    ], true, "user-1");
    const ups = clubUpdates();
    expect(ups[1].params[6]).toBeNull();
  });

  it("rejects the whole group when one member's allocations are wrong", async () => {
    h.rows["21"] = row(21, 4000, { split_parent_id: "20" });
    h.rows["22"] = row(22, 6000, { split_parent_id: "20" });
    const { body } = await assignPartyLedger([
      { id: 21, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: [{ type: "On Account", amount: 4000 }] },
      // Club total, not this row's own 6000 -> wrong.
      { id: 22, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: [{ type: "On Account", amount: 10000 }] },
    ], true, "user-1");

    expect(body.invalid.map(i => i.id)).toEqual([21, 22]);
    for (const i of body.invalid) expect(i.reason).toMatch(/Transaction 22: .*must equal the receipt amount 6000\.00/);
    expect(clubUpdates()).toHaveLength(0);
    expect(safeEnqueueVoucher).not.toHaveBeenCalled();
  });

  it("allows split parts that settle the same bill", async () => {
    h.rows["21"] = row(21, 4000, { split_parent_id: "20" });
    h.rows["22"] = row(22, 6000, { split_parent_id: "20" });
    const { body } = await assignPartyLedger([
      { id: 21, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: [{ type: "Agst Ref", name: "INV-101", amount: 4000 }] },
      { id: 22, party_ledger: "Acme", voucher_type: "receipt", bill_allocations: [{ type: "Agst Ref", name: "INV-101", amount: 6000 }] },
    ], true, "user-1");

    expect(body.invalid).toEqual([]);
    expect(body.queued).toEqual(["21", "22"]);
    expect(clubUpdates().map(u => JSON.parse(u.params[6])[0].name)).toEqual(["INV-101", "INV-101"]);
  });
});
