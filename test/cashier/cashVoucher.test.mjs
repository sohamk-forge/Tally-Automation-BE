import { test } from "node:test";
import assert from "node:assert/strict";
import { createCashVoucherService } from "../../src/services/cashVoucher.service.js";

// Just enough of the two tables, kept in memory, to follow the service's queries.
function fakeDb() {
  const vouchers = [], rows = [];
  let nextId = 1;
  const query = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    const done = (list) => ({ rows: list.map((r) => ({ ...r })), rowCount: list.length });
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(s)) return done([]);
    if (s.includes(".branches")) return done(p[0] === 1 && p[1] === "Cash - Pune" ? [{ ok: 1 }] : []);
    if (s.startsWith("INSERT INTO") && s.includes("cash_payment_vouchers")) {
      const v = { id: nextId++, company_id: p[0], date: p[1], voucher_type: p[2], lines: JSON.parse(p[3]), narration: p[4], account: p[6], version: 1 };
      vouchers.push(v);
      return done([v]);
    }
    if (s.startsWith("INSERT INTO") && s.includes("contra_vouchers")) {
      const r = { id: nextId++, voucher_type: p[2], party_ledger: p[4], bank_ledger: p[5], cash_voucher_id: p[10], status: "PENDING" };
      rows.push(r);
      return done([r]);
    }
    if (s.startsWith("UPDATE") && s.includes("cash_payment_vouchers")) {
      const v = vouchers.find((x) => x.company_id === p[0] && x.id === p[1]);
      Object.assign(v, { voucher_type: p[2], lines: JSON.parse(p[3]), narration: p[4], account: p[6], version: v.version + 1 });
      return done([v]);
    }
    if (s.startsWith("UPDATE") && s.includes("status = 'CANCELLED'")) {
      for (const r of rows) if (p[0].includes(r.id)) r.status = "CANCELLED";
      return done([]);
    }
    if (s.startsWith("DELETE")) {
      vouchers.splice(vouchers.findIndex((v) => v.id === p[0]), 1);
      return done([]);
    }
    if (s.startsWith("SELECT") && s.includes("FROM app") && s.includes("contra_vouchers")) {
      return done(rows.filter((r) => p[0].includes(r.cash_voucher_id) && r.status !== "CANCELLED"));
    }
    if (s.includes("voucher_date = $2")) return done(vouchers.filter((v) => v.company_id === p[0] && v.date === p[1]));
    if (s.includes("id = $2")) {
      const hit = vouchers.find((v) => v.company_id === p[0] && v.id === p[1]);
      return done(hit ? [hit] : []);
    }
    throw new Error(`unexpected query: ${s}`);
  };
  return { rows, query, connect: async () => ({ query, release() {} }) };
}

const day = { companyId: 1, date: "2026-12-22" };
const line = (ledger, amount) => ({ ledger, amount, details: "" });
const make = () => {
  const db = fakeDb(), queued = [];
  return { db, queued, service: createCashVoucherService({ db, enqueue: async (id) => queued.push(id) }) };
};

test("a day holds several payment and receipt vouchers, numbered per type", async () => {
  const { service } = make();
  await service.create({ ...day, type: "payment", lines: [line("Tea", "10")] });
  await service.create({ ...day, type: "receipt", lines: [line("Asha", "500")] });
  await service.create({ ...day, type: "payment", lines: [line("Auto", "20")] });
  const list = await service.list(day);
  assert.deepEqual(list.map((v) => [v.type, v.number]), [["payment", 1], ["receipt", 1], ["payment", 2]]);
});

test("saving again updates the same voucher, and a stale version is refused", async () => {
  const { service } = make();
  const first = await service.create({ ...day, type: "payment", lines: [line("Tea", "10")] });
  const edit = { companyId: 1, id: first.id, type: "receipt", lines: [line("Tea", "15")], version: first.version };
  const saved = await service.save(edit);
  assert.equal(saved.type, "receipt");
  assert.equal(saved.lines[0].amount, "15.00");
  assert.equal((await service.list(day)).length, 1);
  await assert.rejects(service.save(edit), { status: 409 });
});

test("another company cannot read, change or delete a voucher", async () => {
  const { service } = make();
  const v = await service.create({ ...day, type: "payment", lines: [] });
  await assert.rejects(service.save({ companyId: 2, id: v.id, type: "payment", lines: [], version: 1 }), { status: 404 });
  await service.discard({ companyId: 2, id: v.id });
  assert.equal((await service.list(day)).length, 1);
});

test("an unknown type is refused", async () => {
  const { service } = make();
  await assert.rejects(service.create({ ...day, type: "contra", lines: [] }), { status: 400 });
});

test("push sends rows of the voucher's type, then locks it", async () => {
  const { db, queued, service } = make();
  const v = await service.create({ ...day, type: "receipt", lines: [line("Asha", "500"), line("Ravi", "20")] });
  const out = await service.push({ companyId: 1, id: v.id, version: v.version, userId: 5, companyName: "Demo" });
  assert.equal(out.status, "sending");
  assert.deepEqual(db.rows.map((r) => r.voucher_type), ["receipt", "receipt"]);
  assert.equal(queued.length, 1);
  await assert.rejects(service.save({ companyId: 1, id: v.id, type: "receipt", lines: [], version: v.version }), { status: 409 });
});

test("a voucher keeps its branch cash ledger and pushes to it", async () => {
  const { db, service } = make();
  const v = await service.create({ ...day, type: "payment", account: "Cash - Pune", lines: [line("Tea", "10")] });
  assert.equal(v.account, "Cash - Pune");
  const kept = await service.save({ companyId: 1, id: v.id, type: "payment", lines: [line("Tea", "12")], version: 1 });
  assert.equal(kept.account, "Cash - Pune");
  await service.push({ companyId: 1, id: v.id, version: 2, userId: 5, companyName: "Demo" });
  assert.equal(db.rows[0].bank_ledger, "Cash - Pune");
});

test("a ledger that is not a cash ledger of the company is refused", async () => {
  const { service } = make();
  await assert.rejects(service.create({ ...day, type: "payment", account: "HDFC Bank", lines: [] }), { status: 400 });
});
