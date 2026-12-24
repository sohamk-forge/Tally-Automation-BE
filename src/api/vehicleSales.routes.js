import express from "express";
import pool from "../db/index.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import { safeEnqueueSales } from "../queues/sales.queue.js";
import { prepareBookingInvoice, renderAllocationSlip, assertChargeLedgerNames } from "../services/vehicleSalesInvoice.service.js";
import { assertCompanyAccess } from "../middleware/companyAccess.middleware.js";
import {
  CHARGE_TYPES, buildVehicleSalesPreview, isSalesPreviewEligible, stockKey, validateChargeMappings
} from "../services/vehicleSalesPreview.service.js";
import { vehicleTallyItem } from "../services/stockMapping.service.js";

const router = express.Router();
const DB_SCHEMA = "app_test";
const validId = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const reject = (res, status, message) => res.status(status).json({ success: false, message });

// Mirrors the existing booking accountant/admin member_roles authorization.
// A null branch only matches a company-wide role.
async function hasAccountantRole(db, userId, companyId, branchId = null) {
  const result = await db.query(`
    SELECT 1 FROM ${DB_SCHEMA}.member_roles mr
    JOIN ${DB_SCHEMA}.roles r ON r.id = mr.role_id AND r.company_id = mr.company_id
    WHERE mr.user_id = $1 AND mr.company_id = $2 AND mr.revoked_at IS NULL
      AND r.is_active = true AND r.key IN ('accountant','admin')
      AND (mr.branch_id IS NULL OR mr.branch_id = $3)
    LIMIT 1
  `, [userId, companyId, branchId]);
  return result.rowCount > 0;
}
async function authorize(req, res, companyId) {
  if (!validId(companyId)) { reject(res, 400, "Valid company_id is required"); return null; }
  const userId = await resolveUserId(req);
  if (!userId) { reject(res, 401, "Unauthenticated"); return null; }
  if (!(await assertCompanyAccess(req, res, companyId))) return null;
  // Preview and mapping routes use explicit accountant role checks below.
  return userId;
}
async function findLedgers(db, companyId, names) {
  const keys = [...new Set(names.filter(Boolean).map(stockKey))];
  if (!keys.length) return new Map();
  const { rows } = await db.query(`
    SELECT DISTINCT ON (regexp_replace(lower(trim(ledger_name)), '\\s+', ' ', 'g'))
      ledger_name, parent_group, gst_number AS gstin, state
    FROM ${DB_SCHEMA}.all_ledger_details
    WHERE company_id = $1 AND deleted_at IS NULL
      AND regexp_replace(lower(trim(ledger_name)), '\\s+', ' ', 'g') = ANY($2::text[])
    ORDER BY regexp_replace(lower(trim(ledger_name)), '\\s+', ' ', 'g'), id DESC
  `, [companyId, keys]);
  return new Map(rows.map(row => [stockKey(row.ledger_name), row]));
}

router.get("/charge-mappings", async (req, res) => {
  try {
    const companyId = Number(req.query.company_id);
    const userId = await authorize(req, res, companyId);
    if (!userId) return;
    if (!(await hasAccountantRole(pool, userId, companyId))) return reject(res, 403, "Company-wide accountant or admin access required");
    const { rows } = await pool.query(`
      SELECT charge_type, ledger_name, is_active, updated_at
      FROM ${DB_SCHEMA}.vehicle_sales_charge_mappings WHERE company_id = $1
    `, [companyId]);
    const existing = new Map(rows.map(row => [row.charge_type, row]));
    const ledgers = await findLedgers(pool, companyId, rows.map(row => row.ledger_name));
    return res.json({
      success: true, company_id: companyId,
      data: CHARGE_TYPES.map(type => ({
        charge_type: type, ledger_name: null, is_active: false,
        ...existing.get(type),
        ledger_available: ledgers.has(stockKey(existing.get(type)?.ledger_name))
      }))
    });
  } catch (error) {
    console.error("Vehicle Sales charge mapping GET", error);
    return reject(res, 500, "Failed to fetch charge mappings");
  }
});

router.put("/charge-mappings", async (req, res) => {
  let client;
  try {
    const companyId = Number(req.body?.company_id);
    const userId = await authorize(req, res, companyId);
    if (!userId) return;
    if (!(await hasAccountantRole(pool, userId, companyId))) return reject(res, 403, "Company-wide accountant or admin access required");
    let mappings;
    try { mappings = validateChargeMappings(req.body?.mappings); }
    catch (error) { return reject(res, 400, error.message); }
    client = await pool.connect();
    await client.query("BEGIN");
    const ledgers = await findLedgers(client, companyId, mappings.filter(m => m.is_active).map(m => m.ledger_name));
    for (const mapping of mappings) {
      const ledger = ledgers.get(stockKey(mapping.ledger_name));
      if (mapping.is_active && !ledger) {
        await client.query("ROLLBACK");
        return reject(res, 400, "Ledger not synced for this company: " + mapping.ledger_name);
      }
      await client.query(`
        INSERT INTO ${DB_SCHEMA}.vehicle_sales_charge_mappings
          (company_id, charge_type, ledger_name, is_active, updated_by)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (company_id, charge_type) DO UPDATE SET
          ledger_name = EXCLUDED.ledger_name, is_active = EXCLUDED.is_active,
          updated_by = EXCLUDED.updated_by, updated_at = NOW()
      `, [companyId, mapping.charge_type, ledger?.ledger_name ?? mapping.ledger_name, mapping.is_active, userId]);
    }
    await client.query("COMMIT");
    return res.json({ success: true, message: "Charge mappings saved", updated: mappings.length });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("Vehicle Sales charge mapping PUT", error);
    return reject(res, 500, "Failed to save charge mappings");
  } finally { client?.release(); }
});

async function loadBooking(db, companyId, bookingId, lock = false) {
  const { rows } = await db.query(`
    SELECT b.*, c.name AS customer_name, vm.name AS vehicle_model, br.tally_godown,
      co.name AS company_name
    FROM ${DB_SCHEMA}.bookings b
    JOIN ${DB_SCHEMA}.customers c ON c.id = b.customer_id AND c.company_id = b.company_id
    JOIN ${DB_SCHEMA}.vehicle_models vm ON vm.id = b.model_id AND vm.company_id = b.company_id
    JOIN ${DB_SCHEMA}.branches br ON br.id = b.branch_id AND br.company_id = b.company_id
    JOIN ${DB_SCHEMA}.companies co ON co.id = b.company_id
    WHERE b.id = $1 AND b.company_id = $2
    ${lock ? "FOR UPDATE OF b" : ""}
  `, [bookingId, companyId]);
  return rows[0] ?? null;
}

async function authorizeBooking(req, res, db, booking, userId, companyId) {
  if (!booking) { reject(res, 404, "Booking not found"); return false; }
  if (Array.isArray(req.branchScope) && !req.branchScope.includes(booking.branch_id)) {
    reject(res, 403, "Branch access denied"); return false;
  }
  if (!(await hasAccountantRole(db, userId, companyId, booking.branch_id))) {
    reject(res, 403, "Accountant or admin access required for this booking's branch"); return false;
  }
  return true;
}

// A booking keeps the accessory's name as sold; the invoice needs its Tally item as it is named today.
async function withTallyNames(db, companyId, accessories) {
  if (!Array.isArray(accessories) || !accessories.length) return accessories;
  const { rows } = await db.query(
    `SELECT id, tally_item_name FROM ${DB_SCHEMA}.accessories WHERE company_id = $1 AND id = ANY($2::int[])`,
    [companyId, accessories.map(item => Number(item.id)).filter(Number.isInteger)]
  );
  const tally = new Map(rows.map(row => [Number(row.id), row.tally_item_name]));
  return accessories.map(item => ({ ...item, tally_item_name: tally.get(Number(item.id)) ?? null }));
}

async function loadPreview(db, companyId, booking) {
    const [mappingResult, chargeResult, godownResult] = await Promise.all([
      db.query(`SELECT * FROM ${DB_SCHEMA}.company_sales_ledger_mappings WHERE company_id = $1 LIMIT 1`, [companyId]),
      db.query(`SELECT charge_type, ledger_name, is_active FROM ${DB_SCHEMA}.vehicle_sales_charge_mappings WHERE company_id = $1`, [companyId]),
      db.query(`SELECT 1 FROM ${DB_SCHEMA}.godown_details WHERE company_id = $1 AND lower(trim(godown_name)) = lower(trim($2)) LIMIT 1`, [companyId, booking.tally_godown])
    ]);
    const mapping = mappingResult.rows[0] ?? null;
    const chargeMappings = new Map(chargeResult.rows.map(row => [row.charge_type, row]));
    const accessories = await withTallyNames(db, companyId,
      typeof booking.accessories === "string" ? JSON.parse(booking.accessories) : booking.accessories);
    const vehicle = await vehicleTallyItem(db, companyId, booking.model_id, booking.colour);
    const names = [vehicle?.tally_item_name || booking.vehicle_model,
      ...(Array.isArray(accessories) ? accessories.map(item => item.tally_item_name || item.name) : [])];
    const stockResult = await db.query(`
      SELECT DISTINCT ON (regexp_replace(lower(trim(item_name)), '\\s+', ' ', 'g'))
        item_name, unit, batchwise_enabled
      FROM ${DB_SCHEMA}.stock_group_summary
      WHERE company_id = $1 AND deleted_at IS NULL
        AND regexp_replace(lower(trim(item_name)), '\\s+', ' ', 'g') = ANY($2::text[])
      ORDER BY regexp_replace(lower(trim(item_name)), '\\s+', ' ', 'g'), id DESC
    `, [companyId, names.map(stockKey)]);
    const ledgers = await findLedgers(db, companyId, [
      booking.customer_name, mapping?.sales_ledger, ...chargeResult.rows.map(row => row.ledger_name)
    ]);
    const data = buildVehicleSalesPreview({ ...booking, ...vehicle, accessories }, {
      mapping, chargeMappings, ledgers, godownExists: godownResult.rows.length > 0,
      masters: new Map(stockResult.rows.map(row => [stockKey(row.item_name), row]))
    });
    return { data, party: ledgers.get(stockKey(booking.customer_name)), mapping };
}

router.get("/bookings/:booking_id/preview", async (req, res) => {
  try {
    const companyId = Number(req.query.company_id);
    const bookingId = Number(req.params.booking_id);
    if (!validId(bookingId)) return reject(res, 400, "Valid booking_id is required");
    const userId = await authorize(req, res, companyId);
    if (!userId) return;
    const booking = await loadBooking(pool, companyId, bookingId);
    if (!(await authorizeBooking(req, res, pool, booking, userId, companyId))) return;
    if (!isSalesPreviewEligible(booking)) return reject(res, 409, "Booking must have an active bike allocation");
    const { data } = await loadPreview(pool, companyId, booking);
    return res.json({ success: true, data });
  } catch (error) {
    console.error("Vehicle Sales preview", error);
    return reject(res, 500, "Failed to prepare booking Sales preview; check stored booking pricing data");
  }
});

const linkedInvoice = async (db, companyId, bookingId) => {
  const { rows } = await db.query(`
    SELECT id, company_id, company_name, invoice_date, sync_status, error_message,
           print_status, print_error, tally_voucher_number, voucher_row_id,
           vehicle_booking_snapshot
    FROM ${DB_SCHEMA}.sales_invoice_extractions
    WHERE company_id = $1 AND vehicle_booking_id = $2
  `, [companyId, bookingId]);
  return rows[0] ?? null;
};

function invoiceStatus(invoice) {
  const ready = invoice.sync_status === "success" && Boolean(invoice.tally_voucher_number);
  return {
    invoice_id: invoice.id, sync_status: invoice.sync_status,
    voucher_number: invoice.tally_voucher_number, error_message: invoice.error_message,
    print_status: invoice.print_status, print_error: invoice.print_error,
    voucher_row_id: invoice.voucher_row_id,
    sales_pdf_path: ready && invoice.print_status === "ready" && invoice.voucher_row_id
      ? "/api/v1/voucher/" + invoice.voucher_row_id + "/pdf?company_id=" + invoice.company_id : null,
    allocation_print_ready: ready
  };
}

router.post("/bookings/:booking_id/sales-invoice", async (req, res) => {
  let client;
  try {
    const companyId = Number(req.body?.company_id);
    const bookingId = Number(req.params.booking_id);
    if (!validId(bookingId)) return reject(res, 400, "Valid booking_id is required");
    const userId = await authorize(req, res, companyId);
    if (!userId) return;
    client = await pool.connect();
    await client.query("BEGIN");
    const booking = await loadBooking(client, companyId, bookingId, true);
    if (!(await authorizeBooking(req, res, client, booking, userId, companyId))) {
      await client.query("ROLLBACK"); return;
    }
    // Never use the generic Sales API's content/date/amount matcher. This
    // booking is the unique owner of its invoice, even on concurrent calls.
    const existing = await linkedInvoice(client, companyId, bookingId);
    if (existing) {
      await client.query("COMMIT");
      return res.json({ success: true, message: "Booking invoice already exists; check status, do not re-post", data: invoiceStatus(existing) });
    }
    if (!isSalesPreviewEligible(booking)) {
      await client.query("ROLLBACK");
      return reject(res, 409, "Booking must have an active bike allocation");
    }
    if (booking.allocation_status === "allocated" && booking.payment_due_at &&
        Date.parse(booking.payment_due_at) <= Date.now()) {
      await client.query("ROLLBACK");
      return reject(res, 409, "Allocation payment deadline has passed");
    }
    const { data, party, mapping } = await loadPreview(client, companyId, booking);
    let invoice;
    try {
      invoice = prepareBookingInvoice(data, req.body, party, booking.company_name);
      assertChargeLedgerNames(invoice.booking_charge_entries || [], party.ledger_name, mapping);
      if (invoice.cgst_amount || invoice.sgst_amount || invoice.igst_amount) {
        const { rows } = await client.query(`SELECT gstin, state FROM ${DB_SCHEMA}.company_details WHERE company_id = $1 LIMIT 1`, [companyId]);
        const company = rows[0];
        if (!company?.gstin) throw new Error("Nonzero GST requires synced company GST details");
        const partyState = party.gstin ? String(party.gstin).slice(0,2) : stockKey(party.state);
        const companyState = party.gstin ? String(company.gstin).slice(0,2) : stockKey(company.state);
        if (!partyState || !companyState) throw new Error("Confirm and sync customer and company GST states");
        if ((partyState === companyState && invoice.igst_amount) ||
            (partyState !== companyState && (invoice.cgst_amount || invoice.sgst_amount))) {
          throw new Error("GST split does not match the synced customer and company states");
        }
      }
    }
    catch (error) {
      await client.query("ROLLBACK");
      return reject(res, 400, error.message);
    }
    // Retain the accountant's manual Tally availability confirmation and the
    // exact booking snapshot used; do not represent this as a live stock check.
    const snapshot = {
      preview: data, accounting_confirmed_by: userId, accounting_confirmed_at: new Date().toISOString(),
      batch_verification: "accountant_manual", batch_checks: req.body.batch_checks ?? [],
      line_taxes: req.body.line_taxes, charge_taxes: req.body.charge_taxes ?? []
    };
    const { rows } = await client.query(`
      INSERT INTO ${DB_SCHEMA}.sales_invoice_extractions (
        company_id, company_name, customer_name, gstin, invoice_no, invoice_date,
        godown_name, raw_json, sync_status, error_count, user_id, print_requested,
        vehicle_booking_id, vehicle_booking_snapshot, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,NULL,$5,$6,$7,'pending',0,$8,TRUE,$9,$10,NOW(),NOW())
      RETURNING id
    `, [companyId, booking.company_name, invoice.customer_name, invoice.gstin,
        invoice.invoice_date, invoice.godown_name, JSON.stringify(invoice), userId,
        bookingId, JSON.stringify(snapshot)]);
    const invoiceId = rows[0].id;
    await client.query("COMMIT");
    client.release(); client = null;
    try {
      const queued = await safeEnqueueSales(invoiceId, userId);
      return res.status(202).json({ success: true, message: "Booking Sales invoice queued", data: {
        booking_id: bookingId, invoice_id: invoiceId, sync_status: "pending", job_id: queued.jobId
      }});
    } catch (error) {
      console.error("Booking Sales invoice queue", error);
      // Existing Sales startup recovery can enqueue this committed pending row.
      // Never create another row to recover a Redis error.
      return res.status(202).json({ success: true, message: "Invoice saved; queue confirmation unavailable; check status before further action",
        data: { booking_id: bookingId, invoice_id: invoiceId, sync_status: "pending", queue_confirmed: false } });
    }
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("Booking Sales invoice POST", error);
    return reject(res, 500, "Failed to create linked invoice");
  } finally { client?.release(); }
});

async function withLinkedInvoice(req, res, callback) {
  const companyId = Number(req.query.company_id);
  const bookingId = Number(req.params.booking_id);
  if (!validId(bookingId)) return reject(res, 400, "Valid booking_id is required");
  const userId = await authorize(req, res, companyId);
  if (!userId) return;
  const booking = await loadBooking(pool, companyId, bookingId);
  if (!(await authorizeBooking(req, res, pool, booking, userId, companyId))) return;
  const invoice = await linkedInvoice(pool, companyId, bookingId);
  if (!invoice) return reject(res, 404, "No linked Sales invoice");
  return callback(invoice);
}

router.get("/bookings/:booking_id/sales-invoice", async (req, res) => {
  try {
    return await withLinkedInvoice(req, res, invoice =>
      res.json({ success: true, data: invoiceStatus(invoice) }));
  } catch (error) {
    console.error("Booking Sales invoice status", error);
    return reject(res, 500, "Failed to retrieve invoice status");
  }
});

router.get("/bookings/:booking_id/allocation-print", async (req, res) => {
  try {
    return await withLinkedInvoice(req, res, invoice => {
      if (!invoiceStatus(invoice).allocation_print_ready) return reject(res, 409, "Tally Sales voucher number is not ready");
      return res.type("html").set("Cache-Control", "no-store").send(renderAllocationSlip(invoice));
    });
  } catch (error) {
    console.error("Booking allocation print", error);
    return reject(res, 500, "Failed to render allocation slip");
  }
});

export default router;
