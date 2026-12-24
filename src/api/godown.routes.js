import express from "express";
import pool from "../db/index.js";

import { DB_SCHEMA } from "../config/db.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import { godownForUser } from "../services/memberPages.service.js";
import { assertCompanyRefs } from "../middleware/companyAccess.middleware.js";
const router = express.Router();

/* =================================
   GET ALL GODOWNS
   GET /api/godowns?company_id=1
================================= */
router.get("/godowns", async (req, res) => {
  try {
    const { company_id } = req.query;

    if (!company_id) {
      return res.status(400).json({ status: "error", message: "company_id is required" });
    }

    const result = await pool.query(
      `SELECT id, godown_name, created_at, updated_at
       FROM ${DB_SCHEMA}.godown_details
       WHERE company_id = $1
       ORDER BY godown_name ASC`,
      [company_id]
    );

    // The caller's branch godown, preselected on sales, purchase and challan lines.
    const userId = await resolveUserId(req);
    const branchGodown = userId ? await godownForUser(company_id, userId) : "";

    return res.status(200).json({
      status     : "success",
      company_id,
      branch_godown : branchGodown,
      total      : result.rows.length,
      godowns    : result.rows
    });

  } catch (err) {
    console.log("GET GODOWNS ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* =================================
   FIND SINGLE GODOWN BY NAME
   GET /api/godowns/find?company_id=1&name=Main Location
================================= */
router.get("/godowns/find", async (req, res) => {
  try {
    const { company_id, name } = req.query;

    if (!company_id || !name) {
      return res.status(400).json({ status: "error", message: "company_id and name are required" });
    }

    const result = await pool.query(
      `SELECT id, godown_name, created_at, updated_at
       FROM ${DB_SCHEMA}.godown_details
       WHERE company_id = $1
         AND LOWER(TRIM(godown_name)) = LOWER(TRIM($2))
       LIMIT 1`,
      [company_id, name]
    );

    if (!result.rows.length) {
      return res.status(404).json({ status: "error", message: `Godown not found: ${name}` });
    }

    return res.status(200).json({
      status  : "success",
      godown  : result.rows[0]
    });

  } catch (err) {
    console.log("FIND GODOWN ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* =================================
   GODOWN-WISE STOCK (filterable)
   GET /api/godown-stock?company_id=1&godown=Godown 1&item=xyz&min_qty=1&max_qty=50
   godown: exact name (optional); item: partial match on item name (optional);
   min_qty / max_qty: closing quantity range (optional).
================================= */
router.get("/godown-stock", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ status: "error", message: "Not signed in" });

    const { company_id, godown, item, min_qty, max_qty } = req.query;
    if (!company_id) {
      return res.status(400).json({ status: "error", message: "company_id is required" });
    }
    const ok = await assertCompanyRefs(req, res, { ids: [company_id] });
    if (!ok) return;

    const where = ["b.company_id = $1"];
    const params = [company_id];
    const add = (sql, value) => { params.push(value); where.push(sql.replace("?", `$${params.length}`)); };

    if (godown) add("LOWER(TRIM(b.godown_name)) = LOWER(TRIM(?))", godown);
    if (item) add("b.item_name ILIKE ?", `%${String(item).replace(/[%_\\]/g, "\\$&")}%`);
    const min = parseFloat(min_qty);
    const max = parseFloat(max_qty);
    if (Number.isFinite(min)) add("b.closing_qty >= ?", min);
    if (Number.isFinite(max)) add("b.closing_qty <= ?", max);

    // Rows mirror Tally's Godown Summary: stock groups plus ungrouped items.
    // is_group marks the stock-group lines (bold in Tally).
    const result = await pool.query(
      `SELECT b.godown_name, b.item_name, b.unit, b.is_group, b.stock_group,
              b.closing_qty::float AS closing_qty,
              b.closing_rate::float AS closing_rate,
              b.closing_value::float AS closing_value,
              b.synced_at
       FROM ${DB_SCHEMA}.stock_godown_balance b
       WHERE ${where.join(" AND ")}
       ORDER BY b.godown_name ASC, b.id ASC
       LIMIT 50000`,
      params
    );

    const lastSynced = result.rows.reduce(
      (latest, r) => (!latest || r.synced_at > latest ? r.synced_at : latest), null
    );

    return res.status(200).json({
      status: "success",
      company_id,
      total: result.rows.length,
      last_synced: lastSynced,
      rows: result.rows,
    });
  } catch (err) {
    console.log("GET GODOWN STOCK ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

export default router;