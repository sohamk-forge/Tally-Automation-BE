// Party bills for bill-wise Receipts: pending bills of one debtor ledger, a
// one-ledger refresh from Tally, and the party's own vouchers (to pick a bill
// that isn't synced yet). Mounted behind requireSessionAndCompany(), so the
// company_id the client sends is already checked against the caller's access.

import express from "express";
import pool from "../db/index.js";
import { DB_SCHEMA } from "../config/db.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import { getPendingBills, syncPartyBills } from "../services/partyBills.service.js";
import { isTallyConnectorLive, getConnectorOfflineMessage } from "../services/connectorOwner.service.js";

const router = express.Router();

const bad = (res, message) => res.status(400).json({ success: false, message });

/** { companyId, ledger } from query or body, or null after sending a 400. */
function readParams(req, res, source) {
  const companyId = Number(source?.company_id);
  if (!Number.isInteger(companyId) || companyId <= 0) {
    bad(res, "company_id is required");
    return null;
  }
  const ledger = typeof source?.ledger === "string" ? source.ledger.trim() : "";
  if (!ledger) {
    bad(res, "ledger is required");
    return null;
  }
  return { companyId, ledger };
}

const fail = (res, err, what) => {
  console.error(`[party-bills] ${what} failed:`, err);
  res.status(500).json({ success: false, message: `Could not ${what}` });
};

/* GET /?company_id=&ledger= -> pending bills of the ledger */
router.get("/", async (req, res) => {
  const p = readParams(req, res, req.query);
  if (!p) return;
  try {
    const result = await getPendingBills(p.companyId, p.ledger);
    res.json({ success: true, ...result });
  } catch (err) {
    fail(res, err, "load pending bills");
  }
});

/* POST /refresh { company_id, ledger } -> sync the ledger's bills from Tally, then return them */
router.post("/refresh", async (req, res) => {
  const p = readParams(req, res, req.body);
  if (!p) return;
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ success: false, message: "Unauthenticated" });

    if (!(await isTallyConnectorLive(p.companyId, userId))) {
      return res.status(503).json({
        success: false,
        code: "CONNECTOR_OFFLINE",
        message: await getConnectorOfflineMessage(
          p.companyId,
          userId,
          "Tally connector is not running. Please open the connector (and Tally) and try again.",
        ),
      });
    }

    const { rows } = await pool.query(`SELECT name FROM ${DB_SCHEMA}.companies WHERE id = $1`, [p.companyId]);
    if (!rows[0]?.name) return res.status(404).json({ success: false, message: "Company not found" });

    await syncPartyBills(p.companyId, rows[0].name, userId, p.ledger);
    const result = await getPendingBills(p.companyId, p.ledger);
    res.json({ success: true, ...result });
  } catch (err) {
    fail(res, err, "refresh bills from Tally");
  }
});

/* GET /vouchers?company_id=&ledger= -> the party's vouchers, newest first */
router.get("/vouchers", async (req, res) => {
  const p = readParams(req, res, req.query);
  if (!p) return;
  try {
    const { rows } = await pool.query(
      `SELECT voucher_number,
              voucher_type,
              to_char(voucher_date, 'YYYY-MM-DD') AS voucher_date,
              GREATEST(ABS(COALESCE(debit_amount, 0)), ABS(COALESCE(credit_amount, 0))) AS amount
         FROM ${DB_SCHEMA}.vouchers
        WHERE company_id = $1
          AND party_ledger_name = $2
          AND deleted_at IS NULL
        ORDER BY voucher_date DESC NULLS LAST, voucher_number DESC
        LIMIT 200`,
      [p.companyId, p.ledger],
    );
    res.json({
      success: true,
      vouchers: rows.map((r) => ({
        voucher_number: r.voucher_number,
        voucher_type: r.voucher_type,
        voucher_date: r.voucher_date,
        amount: Number(r.amount) || 0,
      })),
    });
  } catch (err) {
    fail(res, err, "load party vouchers");
  }
});

export default router;
