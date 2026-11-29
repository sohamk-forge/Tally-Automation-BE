import { describe, it, expect, vi } from "vitest";

// The worker module opens Redis, starts a BullMQ Worker and runs startup
// recovery on import — stub every side-effecting dependency.
vi.mock("bullmq", () => ({
  Worker: vi.fn(function () {
    this.on = vi.fn();
  }),
}));
vi.mock("ioredis", () => ({ default: vi.fn(function () {}) }));
vi.mock("../../src/db/index.js", () => ({
  default: { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }) },
}));
vi.mock("../../src/queues/voucher.queue.js", () => ({
  voucherQueue: {},
  VOUCHER_QUEUE_NAME: "voucher-test",
  VOUCHER_JOB_OPTIONS: {},
  getVoucherJobId: vi.fn(),
  safeEnqueueVoucher: vi.fn(),
}));
vi.mock("../../src/api/voucher.js", () => ({
  formatVoucherDate: vi.fn(),
  checkDuplicateFromDb: vi.fn(),
  toIsoDate: vi.fn(),
}));
vi.mock("../../src/services/connectorJob.service.js", () => ({ createConnectorJob: vi.fn() }));
vi.mock("../../src/services/connectorOwner.service.js", () => ({ resolveTallyOwner: vi.fn() }));
vi.mock("../../src/services/voucherMastersGuard.js", () => ({
  guardVoucherXml: vi.fn(),
  formatGuardMessage: vi.fn(),
}));
vi.mock("../../src/services/voucherNumbering.service.js", () => ({ ensureVoucherNumber: vi.fn() }));
vi.mock("../../src/services/companyProfile.service.js", () => ({ checkCompanyReady: vi.fn() }));

const { buildLedgers, buildClubLedgers } = await import("../../src/workers/pushVoucher.worker.js");

const ALLOCS = [
  { type: "Agst Ref", name: "INV-101", amount: 2000 },
  { type: "On Account", amount: 8000 },
];

const base = {
  id: 1,
  party_ledger: "Acme Traders",
  bank_ledger: "HDFC Bank",
  instrument_number: "U1",
  amount: "10000",
};

describe("buildLedgers bill allocations", () => {
  it("receipt with allocations: party line carries them, bank line does not", () => {
    const ledgers = buildLedgers({ ...base, voucher_type: "receipt", bill_allocations: ALLOCS }, 10000);
    expect(ledgers[0].ledger_name).toBe("Acme Traders");
    expect(ledgers[0].bill_allocations).toEqual(ALLOCS);
    expect(ledgers[1]).not.toHaveProperty("bill_allocations");
  });

  it("accepts allocations stored as a JSON string", () => {
    const ledgers = buildLedgers(
      { ...base, voucher_type: "receipt", bill_allocations: JSON.stringify(ALLOCS) },
      10000
    );
    expect(ledgers[0].bill_allocations).toEqual(ALLOCS);
  });

  it("receipt with null or empty allocations: no key at all (payload unchanged)", () => {
    for (const bill_allocations of [null, undefined, [], "[]"]) {
      const ledgers = buildLedgers({ ...base, voucher_type: "receipt", bill_allocations }, 10000);
      expect(ledgers[0]).not.toHaveProperty("bill_allocations");
      expect(ledgers[1]).not.toHaveProperty("bill_allocations");
    }
  });

  it("payment never gets allocations", () => {
    const ledgers = buildLedgers({ ...base, voucher_type: "payment", bill_allocations: ALLOCS }, 10000);
    for (const l of ledgers) expect(l).not.toHaveProperty("bill_allocations");
  });
});

describe("buildClubLedgers bill allocations", () => {
  const a = [{ type: "Agst Ref", name: "INV-101", amount: 2500 }];
  const b = [{ type: "On Account", amount: 1500 }];

  it("each member's party line gets its own allocations", () => {
    const ledgers = buildClubLedgers([
      { ...base, id: 1, voucher_type: "receipt", amount: "2500", bill_allocations: a },
      { ...base, id: 2, voucher_type: "receipt", party_ledger: "Beta Stores", amount: "1500", bill_allocations: JSON.stringify(b) },
      { ...base, id: 3, voucher_type: "receipt", party_ledger: "Gamma", amount: "100", bill_allocations: null },
    ]);
    expect(ledgers[0].bill_allocations).toEqual(a);
    expect(ledgers[1].bill_allocations).toEqual(b);
    expect(ledgers[2]).not.toHaveProperty("bill_allocations");
    expect(ledgers[3].ledger_name).toBe("HDFC Bank");
    expect(ledgers[3]).not.toHaveProperty("bill_allocations");
  });

  it("payment club never gets allocations", () => {
    const ledgers = buildClubLedgers([
      { ...base, id: 1, voucher_type: "payment", bill_allocations: a },
      { ...base, id: 2, voucher_type: "payment", bill_allocations: b },
    ]);
    for (const l of ledgers) expect(l).not.toHaveProperty("bill_allocations");
  });
});
