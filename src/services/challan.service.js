/**
 * src/services/challan.service.js
 *
 * Challan numbers: 0001, 0002, 0003 ...
 * - No prefix
 * - Starts from 0001 automatically
 * - If DB is cleared, resets to 0001
 * - User never inputs the number
 *
 * GST handling: gst_enabled is read once per create/update from
 * app_test.company_details and applied to every line item. Non-GST
 * companies get zeroed tax fields instead of computed CGST/SGST/IGST.
 *
 * CHANGE LOG (this revision):
 * - Added challan_type       (free text, e.g. "Delivery Challan",
 *                              "Return Replacement", "Job Work Out";
 *                              defaults to "Delivery Challan")
 * - Added movement_type      ("inward" | "outward", nullable)
 * - Added delivery_person_id (FK -> delivery_persons, validated to
 *                              belong to the same company before save)
 */

import pool from "../db/index.js";

import { DB_SCHEMA } from "../config/db.js";
import { getDeliveryPersonById } from "./delivery-person.service.js";
import { getSiteById } from "./site.service.js";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const CHALLAN_PAD_LENGTH = 4; // 0001, 0002, ...
const ALLOWED_MOVEMENT_TYPES = ["inward", "outward"];

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function round2(n) {
  return Math.round((+n + Number.EPSILON) * 100) / 100;
}

function toNum(v, fallback = 0) {
  const n = parseFloat(v);
  return isNaN(n) ? fallback : n;
}

// Prefixed so a challan number can never be mistaken for (or collide with) a
// quotation number — both sequences count up from 1.
const CHALLAN_NO_PREFIX = "DC No. ";

function formatChallanNo(seq) {
  return `${CHALLAN_NO_PREFIX}${String(seq).padStart(CHALLAN_PAD_LENGTH, "0")}`;
}

function normalizeMovementType(movementType) {
  if (movementType === undefined || movementType === null || movementType === "") {
    return null;
  }
  const normalized = String(movementType).trim().toLowerCase();
  if (!ALLOWED_MOVEMENT_TYPES.includes(normalized)) {
    throw new Error(
      `Invalid movement_type "${movementType}". Allowed: ${ALLOWED_MOVEMENT_TYPES.join(", ")}`
    );
  }
  return normalized;
}

function normalizeChallanType(challanType) {
  const trimmed = String(challanType || "").trim();
  return trimmed || "Delivery Challan";
}

// Validates delivery_person_id (if provided) belongs to this company.
// Returns the id to store (or null).
async function resolveDeliveryPersonId(companyId, deliveryPersonId) {
  if (deliveryPersonId === undefined || deliveryPersonId === null || deliveryPersonId === "") {
    return null;
  }
  const id = Number(deliveryPersonId);
  const person = await getDeliveryPersonById(companyId, id);
  if (!person) {
    throw new Error(`Delivery person ${deliveryPersonId} not found for this company`);
  }
  return id;
}

// Validates site_id (if provided) belongs to this company. Site is optional
// on a challan, so no id at all simply resolves to nulls.
async function resolveSite(companyId, siteId) {
  if (siteId === undefined || siteId === null || siteId === "") {
    return { site_id: null, site_name: null };
  }
  const id = Number(siteId);
  const site = await getSiteById(companyId, id);
  if (!site) {
    throw new Error(`Site ${siteId} not found for this company`);
  }
  return { site_id: id, site_name: site.site_name };
}

function computeItem(item, supplyType = "intrastate", gstEnabled = true) {
  const qty        = toNum(item.qty);
  const rate       = toNum(item.rate);
  const discPct    = toNum(item.discount_percent);

  const grossAmt   = round2(qty * rate);
  const discAmt    = round2(grossAmt * discPct / 100);
  const taxableAmt = round2(grossAmt - discAmt);

  if (!gstEnabled) {
    return {
      item_name:        String(item.item_name || "").trim(),
      godown_name:      String(item.godown_name || "").trim() || null,
      hsn_code:         String(item.hsn_code   || "").trim() || null,
      narration:        String(item.narration || "").trim() || null,
      qty,
      rate,
      gst_rate:         "0%",
      discount_percent: discPct,
      taxable_amount:   taxableAmt,
      cgst_amount:      0,
      sgst_amount:      0,
      igst_amount:      0,
      line_total:       taxableAmt,
      sort_order:       toNum(item.sort_order, 0),
    };
  }

  const gstRateStr = String(item.gst_rate || "0%").replace("%", "");
  const gstRate    = toNum(gstRateStr);
  const totalTax   = round2(taxableAmt * gstRate / 100);

  let cgst = 0, sgst = 0, igst = 0;
  if (supplyType === "interstate") {
    igst = totalTax;
  } else {
    cgst = round2(totalTax / 2);
    sgst = round2(totalTax / 2);
  }

  return {
    item_name:        String(item.item_name || "").trim(),
    godown_name:      String(item.godown_name || "").trim() || null,
    hsn_code:         String(item.hsn_code   || "").trim() || null,
    narration:        String(item.narration || "").trim() || null,
    qty,
    rate,
    gst_rate:         `${gstRate}%`,
    discount_percent: discPct,
    taxable_amount:   taxableAmt,
    cgst_amount:      cgst,
    sgst_amount:      sgst,
    igst_amount:      igst,
    line_total:       round2(taxableAmt + totalTax),
    sort_order:       toNum(item.sort_order, 0),
  };
}

function computeTotals(computedItems) {
  let subTotal = 0, totalCgst = 0, totalSgst = 0, totalIgst = 0;
  for (const it of computedItems) {
    subTotal  += it.taxable_amount;
    totalCgst += it.cgst_amount;
    totalSgst += it.sgst_amount;
    totalIgst += it.igst_amount;
  }
  const totalTax   = round2(totalCgst + totalSgst + totalIgst);
  const grandTotal = round2(subTotal + totalTax);
  return {
    sub_total:   round2(subTotal),
    total_cgst:  round2(totalCgst),
    total_sgst:  round2(totalSgst),
    total_igst:  round2(totalIgst),
    total_tax:   totalTax,
    grand_total: grandTotal,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL: getOrInitSettings  (runs inside transaction, row-locked)
// Auto-creates settings row if missing.
// If DB was cleared (no challans), resets to 0 so next = 0001.
// ─────────────────────────────────────────────────────────────────────────────

async function getOrInitSettings(client, companyId) {
  // Create the row if it's missing, tolerating a concurrent create: two
  // challans being created at once for a company's very first challan both
  // used to try a plain INSERT here and the loser died on the unique key.
  // After this the row always exists, and the FOR UPDATE below serialises
  // everyone who then allocates a number.
  await client.query(
    `INSERT INTO ${DB_SCHEMA}.challan_settings
       (company_id, prefix, pad_length, last_number, updated_at)
     VALUES ($1, '', $2, 0, NOW())
     ON CONFLICT (company_id) DO NOTHING`,
    [companyId, CHALLAN_PAD_LENGTH]
  );

  const settingsRes = await client.query(
    `SELECT * FROM ${DB_SCHEMA}.challan_settings
     WHERE company_id = $1
     FOR UPDATE`,
    [companyId]
  );

  if (settingsRes.rows.length) {
    return settingsRes.rows[0];
}

  // Unreachable in practice (the row was just ensured above); kept as a clear
  // failure rather than returning undefined to the caller.
  throw new Error(`challan_settings row missing for company ${companyId}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL: allocateNextChallanNumber  (runs inside transaction)
// ─────────────────────────────────────────────────────────────────────────────

async function allocateNextChallanNumber(client, companyId) {
  const settings = await getOrInitSettings(client, companyId);
  const nextSeq  = Number(settings.last_number) + 1;

  await client.query(
    `UPDATE ${DB_SCHEMA}.challan_settings
     SET last_number = $1, updated_at = NOW()
     WHERE company_id = $2`,
    [nextSeq, companyId]
  );

  return { challanNo: formatChallanNo(nextSeq), seq: nextSeq };
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL: getGstEnabled  (runs inside transaction)
// ─────────────────────────────────────────────────────────────────────────────

async function getGstEnabled(client, companyId) {
  const res = await client.query(
    `SELECT gst_enabled FROM ${DB_SCHEMA}.company_details WHERE company_id = $1`,
    [companyId]
  );
  return res.rows[0]?.gst_enabled ?? false;
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: peekNextChallanNumber
// Read-only — does NOT increment. Used by GET /api/v1/challan/next-number
// ─────────────────────────────────────────────────────────────────────────────

export async function peekNextChallanNumber(companyId) {
  const result = await pool.query(
    `SELECT
       cs.last_number,
       (SELECT COUNT(*) FROM ${DB_SCHEMA}.challans WHERE company_id = $1) AS challan_count
     FROM ${DB_SCHEMA}.challan_settings cs
     WHERE cs.company_id = $1`,
    [companyId]
  );

 if (!result.rows.length) {
    return {
        next_challan_number: formatChallanNo(1),
        current_seq: 0
    };
}

  const nextSeq = Number(result.rows[0].last_number) + 1;
  return {
    next_challan_number: formatChallanNo(nextSeq),
    current_seq:         Number(result.rows[0].last_number),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: createChallan
// ─────────────────────────────────────────────────────────────────────────────

export async function createChallan(data) {
  const {
    company_id,
    challan_date,
    customer_name      = null,
    customer_gstin     = null,
    customer_address   = null,
    narration          = null,
    supply_type        = "intrastate",
    challan_type,
    movement_type,
    delivery_person_id,
    site_id            = null,
    items              = [],
  } = data;

  let company_name = data.company_name || null;

  if (!company_id)   throw new Error("company_id is required");
  if (!challan_date) throw new Error("challan_date is required");
  if (!items.length) throw new Error("At least one item is required");

  for (const [i, item] of items.entries()) {
    if (!item.item_name) throw new Error(`Item at index ${i} is missing item_name`);
  }

  const normalizedChallanType  = normalizeChallanType(challan_type);
  const normalizedMovementType = normalizeMovementType(movement_type);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (!company_name) {
      const compRes = await client.query(
        `SELECT name FROM ${DB_SCHEMA}.companies WHERE id = $1`,
        [company_id]
      );
      if (compRes.rows.length) company_name = compRes.rows[0].name;
    }

    // Validate delivery_person_id (if any) belongs to this company
    const resolvedDeliveryPersonId = await resolveDeliveryPersonId(company_id, delivery_person_id);

    // Validate site_id (if any) belongs to this company (site is optional)
    const resolvedSite = await resolveSite(company_id, site_id);

    // Determine GST status once, apply to every line item
    const gstEnabled = await getGstEnabled(client, company_id);

    const computedItems = items.map((it) => computeItem(it, supply_type, gstEnabled));
    const totals        = computeTotals(computedItems);

    const { challanNo, seq } = await allocateNextChallanNumber(client, company_id);

    const challanRes = await client.query(
      `INSERT INTO ${DB_SCHEMA}.challans (
        company_id, company_name, challan_number, challan_seq,
        challan_date, customer_name, customer_gstin, customer_address,
        sub_total, total_cgst, total_sgst, total_igst, total_tax, grand_total,
        narration, challan_type, movement_type, delivery_person_id,
        site_id, site_name, status
      ) VALUES (
        $1,$2,$3,$4,
        $5,$6,$7,$8,
        $9,$10,$11,$12,$13,$14,
        $15,$16,$17,$18,
        $19,$20,'DRAFT'
      ) RETURNING *`,
      [
        company_id, company_name, challanNo, seq,
        challan_date, customer_name, customer_gstin, customer_address,
        totals.sub_total, totals.total_cgst, totals.total_sgst,
        totals.total_igst, totals.total_tax, totals.grand_total,
        narration, normalizedChallanType, normalizedMovementType, resolvedDeliveryPersonId,
        resolvedSite.site_id, resolvedSite.site_name,
      ]
    );

    const challan   = challanRes.rows[0];
    const challanId = challan.id;

    const insertedItems = [];
    for (const [idx, it] of computedItems.entries()) {
      const itemRes = await client.query(
        `INSERT INTO ${DB_SCHEMA}.challan_items (
          challan_id, item_name, godown_name, hsn_code, narration,
          qty, rate, gst_rate, discount_percent,
          taxable_amount, cgst_amount, sgst_amount, igst_amount,
          line_total, sort_order
        ) VALUES (
          $1,$2,$3,$4,$5,
          $6,$7,$8,$9,
          $10,$11,$12,$13,
          $14,$15
        ) RETURNING *`,
        [
          challanId, it.item_name, it.godown_name, it.hsn_code, it.narration,
          it.qty, it.rate, it.gst_rate, it.discount_percent,
          it.taxable_amount, it.cgst_amount, it.sgst_amount, it.igst_amount,
          it.line_total, idx,
        ]
      );
      insertedItems.push(itemRes.rows[0]);
    }

    await client.query("COMMIT");
    return { ...challan, items: insertedItems, gst_enabled: gstEnabled };

  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: updateChallan
// Updates an existing challan's header + replaces its line items.
// challan_number/seq are NEVER changed — only the editable fields.
// ─────────────────────────────────────────────────────────────────────────────

export async function updateChallan(challanId, companyId, data) {
  const {
    challan_date,
    customer_name      = null,
    customer_gstin     = null,
    customer_address   = null,
    narration          = null,
    supply_type        = "intrastate",
    challan_type,
    movement_type,
    delivery_person_id,
    site_id            = null,
    items              = [],
  } = data;

  if (!challan_date) throw new Error("challan_date is required");
  if (!items.length) throw new Error("At least one item is required");

  for (const [i, item] of items.entries()) {
    if (!item.item_name) throw new Error(`Item at index ${i} is missing item_name`);
  }

  const normalizedChallanType  = normalizeChallanType(challan_type);
  const normalizedMovementType = normalizeMovementType(movement_type);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existingRes = await client.query(
      `SELECT id FROM ${DB_SCHEMA}.challans
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [challanId, companyId]
    );

    if (!existingRes.rows.length) {
      await client.query("ROLLBACK");
      return null;
    }

    const resolvedDeliveryPersonId = await resolveDeliveryPersonId(companyId, delivery_person_id);

    const resolvedSite = await resolveSite(companyId, site_id);

    const gstEnabled = await getGstEnabled(client, companyId);

    const computedItems = items.map((it) => computeItem(it, supply_type, gstEnabled));
    const totals        = computeTotals(computedItems);

    const updateRes = await client.query(
      `UPDATE ${DB_SCHEMA}.challans SET
        challan_date        = $1,
        customer_name       = $2,
        customer_gstin      = $3,
        customer_address    = $4,
        sub_total           = $5,
        total_cgst          = $6,
        total_sgst          = $7,
        total_igst          = $8,
        total_tax           = $9,
        grand_total         = $10,
        narration           = $11,
        challan_type        = $12,
        movement_type       = $13,
        delivery_person_id  = $14,
        site_id             = $15,
        site_name           = $16,
        updated_at          = NOW()
      WHERE id = $17 AND company_id = $18
      RETURNING *`,
      [
        challan_date, customer_name, customer_gstin, customer_address,
        totals.sub_total, totals.total_cgst, totals.total_sgst,
        totals.total_igst, totals.total_tax, totals.grand_total,
        narration, normalizedChallanType, normalizedMovementType, resolvedDeliveryPersonId,
        resolvedSite.site_id, resolvedSite.site_name,
        challanId, companyId,
      ]
    );

    const challan = updateRes.rows[0];

    await client.query(
      `DELETE FROM ${DB_SCHEMA}.challan_items WHERE challan_id = $1`,
      [challanId]
    );

    const insertedItems = [];
    for (const [idx, it] of computedItems.entries()) {
      const itemRes = await client.query(
        `INSERT INTO ${DB_SCHEMA}.challan_items (
          challan_id, item_name, godown_name, hsn_code, narration,
          qty, rate, gst_rate, discount_percent,
          taxable_amount, cgst_amount, sgst_amount, igst_amount,
          line_total, sort_order
        ) VALUES (
          $1,$2,$3,$4,$5,
          $6,$7,$8,$9,
          $10,$11,$12,$13,
          $14,$15
        ) RETURNING *`,
        [
          challanId, it.item_name, it.godown_name, it.hsn_code, it.narration,
          it.qty, it.rate, it.gst_rate, it.discount_percent,
          it.taxable_amount, it.cgst_amount, it.sgst_amount, it.igst_amount,
          it.line_total, idx,
        ]
      );
      insertedItems.push(itemRes.rows[0]);
    }

    await client.query("COMMIT");
    return { ...challan, items: insertedItems, gst_enabled: gstEnabled };

  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: getAllChallans
// ─────────────────────────────────────────────────────────────────────────────

export async function getAllChallans(companyId, filters = {}) {
  const conditions = ["c.company_id = $1"];
  const values     = [companyId];
  let   idx        = 2;

  if (filters.status) {
    conditions.push(`c.status = $${idx++}`);
    values.push(filters.status.toUpperCase());
  }
  if (filters.from_date) {
    conditions.push(`c.challan_date >= $${idx++}`);
    values.push(filters.from_date);
  }
  if (filters.to_date) {
    conditions.push(`c.challan_date <= $${idx++}`);
    values.push(filters.to_date);
  }
  if (filters.customer_name) {
    conditions.push(`c.customer_name ILIKE $${idx++}`);
    values.push(`%${filters.customer_name}%`);
  }

  const challanRes = await pool.query(
    `SELECT
       c.id,
       c.challan_number,
       c.challan_date,
       c.customer_name,
       c.narration,
       c.status,
       c.grand_total,
       c.challan_type,
       c.movement_type,
       c.delivery_person_id,
       c.site_id,
       c.site_name,
       dp.name  AS delivery_person_name,
       dp.phone_number AS delivery_person_phone
     FROM ${DB_SCHEMA}.challans c
     LEFT JOIN ${DB_SCHEMA}.delivery_persons dp ON dp.id = c.delivery_person_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY c.challan_seq DESC`,
    values
  );

  if (!challanRes.rows.length) return [];

  const challanNumbers = challanRes.rows.map(r => r.challan_number);

  const itemsRes = await pool.query(
    `SELECT
       c.challan_number,
       ci.item_name,
       ci.godown_name,
       ci.hsn_code,
       ci.narration,
       ci.qty,
       ci.rate,
       ci.gst_rate,
       ci.discount_percent,
       ci.line_total
     FROM ${DB_SCHEMA}.challan_items ci
     JOIN ${DB_SCHEMA}.challans c ON c.id = ci.challan_id
     WHERE c.challan_number = ANY($1)
       AND c.company_id = $2
     ORDER BY c.challan_seq DESC, ci.sort_order ASC`,
    [challanNumbers, companyId]
  );

  const itemsMap = {};
  for (const item of itemsRes.rows) {
    if (!itemsMap[item.challan_number]) itemsMap[item.challan_number] = [];
    const { challan_number, ...rest } = item;
    itemsMap[challan_number].push(rest);
  }

  return challanRes.rows.map(c => ({
    id:                    c.id,
    challan_number:        c.challan_number,
    challan_date:          c.challan_date,
    customer_name:         c.customer_name,
    narration:             c.narration,
    status:                c.status,
    grand_total:           c.grand_total,
    challan_type:          c.challan_type,
    movement_type:         c.movement_type,
    site_id:               c.site_id,
    site_name:             c.site_name,
    delivery_person:       c.delivery_person_id
      ? { id: c.delivery_person_id, name: c.delivery_person_name, phone_number: c.delivery_person_phone }
      : null,
    items:                 itemsMap[c.challan_number] || [],
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: getChallanTransactions
// ─────────────────────────────────────────────────────────────────────────────

export async function getChallanTransactions(companyId, filters = {}) {
  const conditions = ["c.company_id = $1"];
  const values     = [companyId];
  let   idx        = 2;

  if (filters.from_date) {
    conditions.push(`DATE(c.challan_date) >= $${idx++}`);
    values.push(filters.from_date);
  }
  if (filters.to_date) {
    conditions.push(`DATE(c.challan_date) <= $${idx++}`);
    values.push(filters.to_date);
  }
  if (filters.party) {
    conditions.push(`LOWER(c.customer_name) LIKE LOWER($${idx++})`);
    values.push(`%${filters.party}%`);
  }
  if (filters.status) {
    conditions.push(`c.status = $${idx++}`);
    values.push(filters.status.toUpperCase());
  }

  const challanRes = await pool.query(
    `SELECT
       c.id,
       c.company_id,
       c.company_name,
       c.challan_number,
       c.challan_date,
       c.customer_name,
       c.customer_gstin,
       c.customer_address,
       c.narration,
       c.status,
       c.sub_total,
       c.total_cgst,
       c.total_sgst,
       c.total_igst,
       c.total_tax,
       c.grand_total,
       c.challan_type,
       c.movement_type,
       c.delivery_person_id,
       dp.name  AS delivery_person_name,
       dp.phone_number AS delivery_person_phone,
       c.created_at,
       c.updated_at
     FROM ${DB_SCHEMA}.challans c
     LEFT JOIN ${DB_SCHEMA}.delivery_persons dp ON dp.id = c.delivery_person_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY c.challan_date DESC, c.id DESC`,
    values
  );

  if (!challanRes.rows.length) return [];

  const challanIds = challanRes.rows.map((r) => r.id);

  const itemsRes = await pool.query(
    `SELECT *
     FROM ${DB_SCHEMA}.challan_items
     WHERE challan_id = ANY($1)
     ORDER BY challan_id, sort_order ASC, id ASC`,
    [challanIds]
  );

  const itemsMap = {};
  for (const item of itemsRes.rows) {
    if (!itemsMap[item.challan_id]) itemsMap[item.challan_id] = [];
    itemsMap[item.challan_id].push(item);
  }

  return challanRes.rows.map((c) => ({
    id:                c.id,
    company_id:        c.company_id,
    company_name:      c.company_name,
    challan_number:    c.challan_number,
    challan_date:      c.challan_date,
    customer_name:     c.customer_name,
    customer_gstin:    c.customer_gstin,
    customer_address:  c.customer_address,
    narration:         c.narration,
    status:            c.status,
    sub_total:         c.sub_total,
    total_cgst:        c.total_cgst,
    total_sgst:        c.total_sgst,
    total_igst:        c.total_igst,
    total_tax:         c.total_tax,
    grand_total:       c.grand_total,
    challan_type:      c.challan_type,
    movement_type:     c.movement_type,
    delivery_person:   c.delivery_person_id
      ? { id: c.delivery_person_id, name: c.delivery_person_name, phone_number: c.delivery_person_phone }
      : null,
    created_at:        c.created_at,
    updated_at:        c.updated_at,
    items:             itemsMap[c.id] || [],
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: getChallanById
// ─────────────────────────────────────────────────────────────────────────────
export async function getChallanById(challanId, companyId) {
  const challanRes = await pool.query(
    `SELECT c.*, dp.name AS delivery_person_name, dp.phone_number AS delivery_person_phone
     FROM ${DB_SCHEMA}.challans c
     LEFT JOIN ${DB_SCHEMA}.delivery_persons dp ON dp.id = c.delivery_person_id
     WHERE c.id = $1 AND c.company_id = $2`,
    [challanId, companyId]
  );
  if (!challanRes.rows.length) return null;

  const itemsRes = await pool.query(
    `SELECT * FROM ${DB_SCHEMA}.challan_items
     WHERE challan_id = $1
     ORDER BY sort_order ASC, id ASC`,
    [challanId]
  );

  // Pull the live company profile (name/address/email/gstin/state/gst_enabled)
  // for the PDF header, rather than relying only on the snapshot columns
  // stored on the challans row at creation time.
  const companyDetailsRes = await pool.query(
    `SELECT company_name, address, state, email, gstin, gst_enabled
     FROM ${DB_SCHEMA}.company_details
     WHERE company_id = $1`,
    [companyId]
  );
  const companyDetails = companyDetailsRes.rows[0] || {};
  const gstEnabled = companyDetails.gst_enabled ?? false;

  const {
    delivery_person_name,
    delivery_person_phone,
    delivery_person_id,
    ...challanFields
  } = challanRes.rows[0];

  return {
    ...challanFields,
    delivery_person_id,
    delivery_person: delivery_person_id
      ? { id: delivery_person_id, name: delivery_person_name, phone_number: delivery_person_phone }
      : null,
    items: itemsRes.rows,
    gst_enabled: gstEnabled,
    // Fresh company profile for the PDF — falls back to the stored
    // challans.company_name snapshot only if company_details has none.
    company_name:    companyDetails.company_name || challanFields.company_name,
    company_address: companyDetails.address || null,
    company_state:   companyDetails.state || null,
    company_email:   companyDetails.email || null,
    company_gstin:   companyDetails.gstin || null,
  };
}
// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: updateChallanStatus
// ─────────────────────────────────────────────────────────────────────────────

export async function updateChallanStatus(challanId, companyId, status) {
  const allowed = ["DRAFT", "CONFIRMED", "CANCELLED", "INVOICED"];
  if (!allowed.includes(status)) {
    throw new Error(`Invalid status. Allowed: ${allowed.join(", ")}`);
  }

  const result = await pool.query(
    `UPDATE ${DB_SCHEMA}.challans
     SET status = $1, updated_at = NOW()
     WHERE id = $2 AND company_id = $3
     RETURNING *`,
    [status, challanId, companyId]
  );

  return result.rows[0] || null;
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: markChallansInvoiced
// Called once a Sales Invoice is successfully created/queued against one or
// more delivery challans, so they stop showing up in "Bills to be Made".
// Matches by challan_number (that's all the invoice payload carries), scoped
// to the company so numbers can't collide across tenants.
// ─────────────────────────────────────────────────────────────────────────────

// customerName (optional) additionally requires the challan to belong to that
// customer — used when the caller can't say for sure the number is a challan's.
export async function markChallansInvoiced(companyId, challanNumbers, customerName = null) {
  const numbers = [...new Set((challanNumbers || []).map((n) => String(n || "").trim()).filter(Boolean))];
  if (!numbers.length) return 0;

  const result = await pool.query(
    `UPDATE ${DB_SCHEMA}.challans
     SET status = 'INVOICED', updated_at = NOW()
     WHERE company_id = $1 AND challan_number = ANY($2)
       AND ($3::text IS NULL OR LOWER(TRIM(customer_name)) = LOWER(TRIM($3)))
     RETURNING id`,
    [companyId, numbers, customerName]
  );

  return result.rowCount;
}

export async function deleteChallan(challanId, companyId) {
    const client = await pool.connect();

    const fail = (status, message) => {
        const error = new Error(message);
        error.status = status;
        throw error;
    };

    try {
        await client.query("BEGIN");

        // 1. Fetch and lock challan
        const result = await client.query(`
            SELECT
                id,
                company_id,
                challan_number,
                status
            FROM ${DB_SCHEMA}.challans
            WHERE id = $1
            AND company_id = $2
            FOR UPDATE
        `, [challanId, companyId]);

        if (!result.rowCount) {
            fail(404, "Challan not found");
        }

        const challan = result.rows[0];

        // 2. Only draft challans can be deleted
        if (challan.status !== "DRAFT") {
            fail(409, "Only draft challans can be deleted");
        }

        // 3. Check exchange-bike resale dependency
        const resaleResult = await client.query(`
            SELECT id
            FROM ${DB_SCHEMA}.exchange_bike_resales
            WHERE challan_id = $1
            LIMIT 1
        `, [challanId]);

        if (resaleResult.rowCount > 0) {
            fail(409, "Challan is linked to an exchange-bike resale");
        }

        // 4. Check sales invoice dependency
        const invoiceResult = await client.query(`
            SELECT s.id
            FROM ${DB_SCHEMA}.sales_invoice_extractions s

            CROSS JOIN LATERAL jsonb_array_elements(
                CASE
                    WHEN jsonb_typeof(
                        s.raw_json->'delivery_challans'
                    ) = 'array'
                    THEN s.raw_json->'delivery_challans'
                    ELSE '[]'::jsonb
                END
            ) AS dc

            WHERE s.company_id = $1
            AND TRIM(dc->>'number') = $2
            AND COALESCE(dc->>'source', 'challan')
                <> 'quotation'

            LIMIT 1
        `, [
            companyId,
            challan.challan_number
        ]);

        if (invoiceResult.rowCount > 0) {
            fail(409, "Challan is linked to a sales invoice");
        }

        // 5. Delete challan
        const deleted = await client.query(`
            DELETE FROM ${DB_SCHEMA}.challans
            WHERE id = $1
            AND company_id = $2
            RETURNING
                id,
                company_id,
                challan_number,
                status
        `, [challanId, companyId]);

        await client.query("COMMIT");

        return deleted.rows[0];

    } catch (error) {

        await client.query("ROLLBACK")
            .catch(console.error);

        throw error;

    } finally {
        client.release();
    }
}