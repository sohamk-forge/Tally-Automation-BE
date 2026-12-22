import express from "express";
import db from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import { safeEnqueueVoucher } from "../queues/voucher.queue.js";
import { createCashVoucherService } from "../services/cashVoucher.service.js";
import { CASH_LEDGER } from "../services/cashVoucherRules.js";

const router = express.Router();
const service = createCashVoucherService({ db, enqueue: safeEnqueueVoucher });

const isDate = (value) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

// Mounted behind requireSessionAndCompany, which checks the company named here is the caller's.
const handle = (run) => async (req, res) => {
  try {
    const companyId = Number(req.query.company_id ?? req.body?.company_id);
    if (!Number.isInteger(companyId) || companyId <= 0) {
      return res.status(400).json({ success: false, message: "company_id is required" });
    }
    const id = req.params.id === undefined ? undefined : Number(req.params.id);
    if (id !== undefined && !(Number.isInteger(id) && id > 0 && id <= 2147483647)) {
      return res.status(400).json({ success: false, message: "Unknown voucher" });
    }
    return res.json({ success: true, data: await run(req, { companyId, id }) });
  } catch (err) {
    if (!err.status) console.error("CASH VOUCHER ERROR:", err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.status ? err.message : "Something went wrong with the cash voucher."
    });
  }
};

const day = (value) => {
  if (!isDate(value)) throw Object.assign(new Error("The date must be YYYY-MM-DD"), { status: 400 });
  return value;
};

router.get("/", handle((req, { companyId }) => service.list({ companyId, date: day(req.query.date) })));

router.get("/:id", handle((req, key) => service.get(key)));

router.post("/", handle(async (req, { companyId }) => {
  const { date, type, lines, narration } = req.body || {};
  return service.create({ companyId, date: day(date), type, lines, narration, userId: await resolveUserId(req) });
}));

router.put("/:id", handle(async (req, key) => {
  const { type, lines, narration, version } = req.body || {};
  return service.save({ ...key, type, lines, narration, version, userId: await resolveUserId(req) });
}));

router.delete("/:id", handle(async (req, key) => {
  await service.discard(key);
  return null;
}));

router.post("/:id/push", handle(async (req, key) => {
  const { version, company_name: companyName, bank_ledger: bankLedger } = req.body || {};
  const userId = await resolveUserId(req);
  const refuse = (status, message) => { throw Object.assign(new Error(message), { status }); };
  if (!userId) refuse(404, "No profile found for this account");
  if (!String(companyName || "").trim()) refuse(400, "company_name is required");
  // The page rules check branch-limited people against this value, so it must be the one used.
  if (bankLedger !== CASH_LEDGER) refuse(400, `This voucher is always on the ${CASH_LEDGER} ledger`);
  return service.push({ ...key, version, userId, companyName: String(companyName).trim() });
}));

export default router;
