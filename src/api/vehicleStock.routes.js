// Vehicle stock: Tally godown items, their mapping to models and accessories, and what can be sold.
import express from "express";
import pool from "../db/index.js";
import { assertCompanyAccess } from "../middleware/companyAccess.middleware.js";
import { branchGodownsFor } from "../services/memberPages.service.js";
import { acknowledgeRename, allocationBatches, listStockItems, saveMapping, sellableIds } from "../services/stockMapping.service.js";
import { resolveUserId } from "../utils/resolveUserId.js";

const router = express.Router();
const validId = (value) => Number.isSafeInteger(value) && value > 0;

const handle = (label, run) => async (req, res) => {
  try {
    const companyId = Number(req.method === "GET" ? req.query.company_id : req.body?.company_id);
    if (!validId(companyId)) return res.status(400).json({ success: false, message: "Valid company_id is required" });
    const userId = await resolveUserId(req);
    if (!userId) return res.status(401).json({ success: false, message: "Unauthenticated user" });
    if (!(await assertCompanyAccess(req, res, companyId))) return;
    return await run(req, res, companyId, userId);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, message: error.message });
    console.error(`Vehicle stock ${label}:`, error);
    return res.status(500).json({ success: false, message: `Failed to ${label}` });
  }
};

router.get("/items", handle("load vehicle stock", async (req, res, companyId, userId) => {
  const godowns = await branchGodownsFor(companyId, userId);
  return res.json({ success: true, godowns, data: await listStockItems(pool, companyId, godowns) });
}));

router.put("/mapping", handle("save the mapping", async (req, res, companyId) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await saveMapping(client, companyId, req.body);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return res.json({ success: true, message: "Mapping saved" });
}));

router.post("/acknowledge", handle("acknowledge the rename", async (req, res, companyId) => {
  const item = String(req.body?.item_name ?? "").trim();
  if (!item) return res.status(400).json({ success: false, message: "item_name is required" });
  await acknowledgeRename(pool, companyId, item);
  return res.json({ success: true });
}));

router.get("/sellable", handle("load sellable stock", async (req, res, companyId) => {
  const branchId = Number(req.query.branch_id);
  if (!validId(branchId)) return res.status(400).json({ success: false, message: "Valid branch_id is required" });
  return res.json({ success: true, data: await sellableIds(pool, companyId, branchId) });
}));

// Mounted under /api/bookings, so the booking's branch is checked like its other routes.
export const bookingStockRouter = express.Router();
bookingStockRouter.get("/:id/stock-batches", handle("load the batch numbers", async (req, res, companyId) => {
  const bookingId = Number(req.params.id);
  if (!validId(bookingId)) return res.status(400).json({ success: false, message: "Valid booking id is required" });
  return res.json({ success: true, data: await allocationBatches(pool, companyId, bookingId) });
}));

export default router;
