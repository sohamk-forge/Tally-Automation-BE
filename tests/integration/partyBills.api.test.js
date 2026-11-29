import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";

// No DB / Tally: every collaborator of the router is mocked.
const query = vi.fn();
vi.mock("../../src/db/index.js", () => ({ default: { query: (...a) => query(...a) } }));

const getPendingBills = vi.fn();
const syncPartyBills = vi.fn();
vi.mock("../../src/services/partyBills.service.js", () => ({
  getPendingBills: (...a) => getPendingBills(...a),
  syncPartyBills: (...a) => syncPartyBills(...a),
}));

const isTallyConnectorLive = vi.fn();
const getConnectorOfflineMessage = vi.fn();
vi.mock("../../src/services/connectorOwner.service.js", () => ({
  isTallyConnectorLive: (...a) => isTallyConnectorLive(...a),
  getConnectorOfflineMessage: (...a) => getConnectorOfflineMessage(...a),
}));

vi.mock("../../src/utils/resolveUserId.js", () => ({ resolveUserId: async () => 7 }));

const { default: partyBillsRoutes } = await import("../../src/api/partyBills.routes.js");

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/party-bills", partyBillsRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/v1/party-bills`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  query.mockReset();
  getPendingBills.mockReset();
  syncPartyBills.mockReset();
  isTallyConnectorLive.mockReset();
  getConnectorOfflineMessage.mockReset();
});

const getJson = async (path) => {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
};
const postJson = async (path, payload) => {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
};

const BILLS = {
  is_billwise: true,
  synced_at: "2026-11-29T10:00:00.000Z",
  bills: [{ bill_name: "INV-1", bill_date: "2026-11-01", due_date: null, pending_amount: 1500 }],
};

describe("GET /api/v1/party-bills", () => {
  it("400s when ledger is missing", async () => {
    const { status, body } = await getJson("?company_id=5");
    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.message).toBeTruthy();
    expect(getPendingBills).not.toHaveBeenCalled();
  });

  it("400s when ledger is blank", async () => {
    const { status } = await getJson("?company_id=5&ledger=%20%20");
    expect(status).toBe(400);
  });

  it("returns the pending bills of the trimmed ledger", async () => {
    getPendingBills.mockResolvedValue(BILLS);
    const { status, body } = await getJson("?company_id=5&ledger=%20Acme%20Ltd%20");
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, ...BILLS });
    expect(getPendingBills).toHaveBeenCalledWith(5, "Acme Ltd");
  });
});

describe("POST /api/v1/party-bills/refresh", () => {
  it("400s when ledger is missing", async () => {
    const { status, body } = await postJson("/refresh", { company_id: 5 });
    expect(status).toBe(400);
    expect(body.success).toBe(false);
  });

  it("503s with CONNECTOR_OFFLINE when the connector is off", async () => {
    isTallyConnectorLive.mockResolvedValue(false);
    getConnectorOfflineMessage.mockResolvedValue("Connector is off");
    const { status, body } = await postJson("/refresh", { company_id: 5, ledger: "Acme Ltd" });
    expect(status).toBe(503);
    expect(body).toMatchObject({ success: false, code: "CONNECTOR_OFFLINE", message: "Connector is off" });
    expect(isTallyConnectorLive).toHaveBeenCalledWith(5, 7);
    expect(syncPartyBills).not.toHaveBeenCalled();
  });

  it("syncs the one ledger then returns its pending bills", async () => {
    isTallyConnectorLive.mockResolvedValue(true);
    query.mockResolvedValue({ rows: [{ name: "Demo Co" }] });
    syncPartyBills.mockResolvedValue({ count: 1 });
    getPendingBills.mockResolvedValue(BILLS);
    const { status, body } = await postJson("/refresh", { company_id: 5, ledger: " Acme Ltd " });
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, ...BILLS });
    expect(syncPartyBills).toHaveBeenCalledWith(5, "Demo Co", 7, "Acme Ltd");
    expect(getPendingBills).toHaveBeenCalledWith(5, "Acme Ltd");
  });
});

describe("GET /api/v1/party-bills/vouchers", () => {
  it("400s when ledger is missing", async () => {
    const { status } = await getJson("/vouchers?company_id=5");
    expect(status).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it("returns the party's vouchers newest first", async () => {
    query.mockResolvedValue({
      rows: [
        { voucher_number: "S-2", voucher_type: "Sales", voucher_date: "2026-11-20", amount: "1500.00" },
        { voucher_number: "S-1", voucher_type: "Sales", voucher_date: "2026-11-01", amount: "800" },
      ],
    });
    const { status, body } = await getJson("/vouchers?company_id=5&ledger=Acme%20Ltd");
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.vouchers).toEqual([
      { voucher_number: "S-2", voucher_type: "Sales", voucher_date: "2026-11-20", amount: 1500 },
      { voucher_number: "S-1", voucher_type: "Sales", voucher_date: "2026-11-01", amount: 800 },
    ]);

    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual([5, "Acme Ltd"]);
    expect(sql).toMatch(/party_ledger_name\s*=\s*\$2/);
    expect(sql).toMatch(/deleted_at IS NULL/i);
    expect(sql).toMatch(/ORDER BY\s+voucher_date DESC/i);
    expect(sql).toMatch(/LIMIT 200/i);
    expect(sql).toMatch(/to_char\(voucher_date, 'YYYY-MM-DD'\)/);
    expect(sql).toMatch(/GREATEST/i);
  });
});
