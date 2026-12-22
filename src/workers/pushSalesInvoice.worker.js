console.log("🚀 pushSalesInvoice.worker.js loaded");

import { Worker } from "bullmq";
import IORedis from "ioredis";
import pool from "../db/index.js";
import { DB_SCHEMA } from "../config/db.js";
import { SALES_QUEUE_NAME, safeEnqueueSales } from "../queues/sales.queue.js";
import { safeEnqueueSalesPrint } from "../queues/salesPrint.queue.js";
import { createConnectorJob } from "../services/connectorJob.service.js";
import { resolveConnectorForCompany, getConnectorOfflineMessage } from "../services/connectorOwner.service.js";
import { generateXmlViaQueue } from "../queues/xmlGeneration.queue.js";
import { findBestItemMatch } from "../utils/fuzzyItemMatch.js";
import { isNonGstCompany } from "../services/companyGstStatus.service.js";
import { checkCompanyReady } from "../services/companyProfile.service.js";
import { ensureInvoiceVoucherNumber } from "../services/voucherNumbering.service.js";
import { getSalesVoucherExistsXML, getLedgerVoucherByMasterIdXML } from "../services/xmlBuilder.js";
import { firstVoucherNode, cleanText, tallyDateToIso } from "../services/voucherUpsert.service.js";
import { sendToTallyViaConnector } from "../services/connectorSync.service.js";
import { parseXML, parseXMLKeepText } from "../services/parser.js";
import { resolveStateName, normalizeStateName } from "../utils/gstState.js";
import { pushedLedgerStillInTally, pushedStockItemStillInTally } from "../utils/masterSoftDelete.js";
import { SAP_UPLOAD_SOURCE, checkSapSalesInvoice } from "../services/salesSapBilling.js";
import { guardVoucherXml, buildInvoiceFailure } from "../services/voucherMastersGuard.js";
import { normalizeStockName, prepareSalesBatchLines } from "../services/salesBatches.js";
import { validateBookingChargeEntries } from "../services/vehicleSalesInvoice.service.js";

const connection = new IORedis({
  host: process.env.REDIS_HOST || "127.0.0.1",
  password: process.env.REDIS_PASSWORD || undefined,
  port: Number(process.env.REDIS_PORT || 6379),
  maxRetriesPerRequest: null
});

function isTemporarySalesError(error) {
  const code = String(error?.code || "").toUpperCase();
  const message = String(error?.message || "").toLowerCase();

  return (
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EAI_AGAIN",
      "ENOTFOUND"
    ].includes(code) ||
    message.includes("connection timeout") ||
    message.includes("timeout") ||
    message.includes("no active connector") ||
    message.includes("tally server unavailable") ||
    message.includes("server unavailable") ||
    message.includes("network") ||
    message.includes("fetch failed") ||
    message.includes("socket hang up")
  );
}

async function ledgerExists(companyId, ledgerName) {
  if (!ledgerName) return false;

  const found = await pool.query(
    `
    SELECT 1
    FROM ${DB_SCHEMA}.all_ledger_details
    WHERE company_id = $1 AND LOWER(TRIM(ledger_name)) = LOWER(TRIM($2)) AND deleted_at IS NULL
    UNION
    SELECT 1
    FROM ${DB_SCHEMA}.push_ledger pl
    WHERE company_id = $1 AND LOWER(TRIM(ledger_name)) = LOWER(TRIM($2)) AND status = 'success'
      AND ${pushedLedgerStillInTally(DB_SCHEMA, "pl")}
    LIMIT 1
    `,
    [companyId, ledgerName]
  );

  return found.rows.length > 0;
}

// Returns { exists, matchedName } rather than a bare boolean — when the
// only reason this passes is a fuzzy match (no exact name on file), the
// caller needs the REAL name back so it can correct the invoice's own
// line item before generating XML. Previously this returned true/false
// only, so a fuzzy-matched item passed validation but the invoice still
// carried its original (typo'd/differently-formatted) name straight
// through to the push — validation said "fine" while the actual pushed
// data was never fixed.
async function stockItemExists(companyId, stockItemName) {
  if (!stockItemName) return { exists: false, matchedName: null };

  // regexp_replace collapses any run of internal whitespace to a single
  // space on both sides — TRIM alone only strips the ends, so a bulk-upload
  // sheet's item name differing from the Tally-synced one by a double
  // space or a missing space mid-name used to register as "doesn't exist".
  const found = await pool.query(
    `
    SELECT 1
    FROM ${DB_SCHEMA}.stock_group_summary
    WHERE company_id = $1 AND regexp_replace(LOWER(TRIM(item_name)), '\\s+', ' ', 'g') = regexp_replace(LOWER(TRIM($2)), '\\s+', ' ', 'g') AND deleted_at IS NULL
    UNION
    SELECT 1
    FROM ${DB_SCHEMA}.push_stock_item psi
    WHERE company_id = $1 AND regexp_replace(LOWER(TRIM(item_name)), '\\s+', ' ', 'g') = regexp_replace(LOWER(TRIM($2)), '\\s+', ' ', 'g') AND status = 'success'
      AND ${pushedStockItemStillInTally(DB_SCHEMA, "psi")}
    LIMIT 1
    `,
    [companyId, stockItemName]
  );

  if (found.rows.length > 0) return { exists: true, matchedName: null }; // exact match — no rename needed

  // Exact match (even whitespace-normalized) failed — fall back to a
  // fuzzy match against real item names for trivial typo/punctuation
  // drift, so a near-identical name doesn't force the user into creating
  // a duplicate stock item. Only auto-accepted above a high threshold.
  const allNames = await pool.query(
    `
    SELECT item_name FROM ${DB_SCHEMA}.stock_group_summary WHERE company_id = $1 AND deleted_at IS NULL
    UNION
    SELECT item_name FROM ${DB_SCHEMA}.push_stock_item psi WHERE company_id = $1 AND status = 'success'
      AND ${pushedStockItemStillInTally(DB_SCHEMA, "psi")}
    `,
    [companyId]
  );

  const matchedName = findBestItemMatch(allNames.rows.map((r) => r.item_name), stockItemName);
  return { exists: Boolean(matchedName), matchedName: matchedName || null };
}

// Real, registered state on file for this customer's ledger — the same
// UNION source ledgerExists() already trusts as "does this ledger exist"
// (synced Tally data, or a push we've already recorded as successful).
async function getPartyLedgerState(companyId, partyName) {
  if (!partyName) return null;

  const found = await pool.query(
    `
    SELECT state FROM ${DB_SCHEMA}.all_ledger_details
    WHERE company_id = $1 AND LOWER(TRIM(ledger_name)) = LOWER(TRIM($2)) AND state IS NOT NULL AND TRIM(state) != ''
    UNION
    SELECT state FROM ${DB_SCHEMA}.push_ledger
    WHERE company_id = $1 AND LOWER(TRIM(ledger_name)) = LOWER(TRIM($2)) AND status = 'success' AND state IS NOT NULL AND TRIM(state) != ''
    LIMIT 1
    `,
    [companyId, partyName]
  );

  return found.rows[0]?.state || null;
}

/**
 * Validates every ledger and stock item referenced on the invoice against
 * synced master data — collecting ALL failures rather than stopping at
 * the first one, so the user gets one complete report instead of
 * fixing issues one at a time across repeated push attempts.
 */
async function validateSalesInvoice(invoice, mapping, companyId) {
  const missingLedgers = [];
  const missingStockItems = [];
  // Unit of Measure / Type of Supply captured for each missing item, keyed
  // by name — sourced from the line item itself (e.g. the SAP-format bulk
  // upload's UnitOfMeasurement/Material Number/CategoryOfProduct columns,
  // see bulkSalesV2.worker.js) when present, so the "+ Create Item" modal
  // in the Review tab can prefill them instead of the user typing them in
  // again. Absent for invoices created any other way — those fields just
  // come back blank, same as before this existed.
  const missingStockItemDetails = {};

  // STAGE 1: mapped ledgers (sales, CGST, SGST, IGST, conditional TDS/cess/round-off)
  // sales_ledger, cgst_ledger, sgst_ledger, igst_ledger are always required.
  // tds_ledger / cess_ledger / rounded_off_ledger are only required when the
  // invoice actually carries a nonzero amount for that component.
  // Non-GST companies (no GSTIN from Tally) have no CGST/SGST/IGST to validate.
  const nonGst = await isNonGstCompany(companyId);
  const taxLedgers = nonGst
    ? []
    : [
        { field: "cgst_ledger", value: mapping.cgst_ledger },
        { field: "sgst_ledger", value: mapping.sgst_ledger },
        { field: "igst_ledger", value: mapping.igst_ledger },
      ];

  const ledgersToValidate = [
    { field: "sales_ledger", value: mapping.sales_ledger },
    ...taxLedgers,

    ...(Number(invoice.tds_amount || 0) !== 0
      ? [{ field: "tds_ledger", value: mapping.tds_ledger }]
      : []),

    ...(Number(invoice.cess_amount || 0) !== 0
      ? [{ field: "cess_ledger", value: mapping.cess_ledger }]
      : []),

    ...(Number(invoice.round_off || 0) !== 0
      ? [{ field: "rounded_off_ledger", value: mapping.rounded_off_ledger }]
      : [])
  ];
  // Note: mapping now comes from company_sales_ledger_mappings, which
  // actually has a sales_ledger column — this check will now run for real
  // instead of always being skipped due to an undefined value.

  for (const { field, value } of ledgersToValidate) {

    if (!value) {
      // Mapping itself is missing/blank — flag it explicitly rather than
      // silently skipping the check (which previously let an empty
      // sales_ledger sail through and produce <LEDGERNAME/> in the XML).
      missingLedgers.push({
        field,
        ledger: `(mapping missing for ${field})`
      });
      continue;
    }

    const exists = await ledgerExists(companyId, value);
    if (!exists) {
      missingLedgers.push({ field, ledger: value });
    }
  }

  // STAGE 2: customer/party ledger
  const partyLedgerName = invoice.party_ledger || invoice.customer_name;
  if (partyLedgerName) {
    const exists = await ledgerExists(companyId, partyLedgerName);
    if (!exists) {
      missingLedgers.push({ field: "party_ledger", ledger: partyLedgerName });
    }
  }

  // STAGE 3: stock items on every line item
  // Fixed: invoice JSON uses "line_items" with "item_name", not "items"/"stock_name"/"name" —
  // the previous version silently never matched anything, so validation
  // always passed even when stock items were genuinely missing.
  const lineItems = Array.isArray(invoice.line_items) ? invoice.line_items : [];
  const renamedItems = [];
  for (const item of lineItems) {
    const stockName = (item.item_name || item.stock_name || item.name || "").trim();
    if (!stockName) continue;

    const { exists, matchedName } = await stockItemExists(companyId, stockName);
    if (!exists) {
      if (!missingStockItems.includes(stockName)) {
        missingStockItems.push(stockName);
      }
      if (!missingStockItemDetails[stockName]) {
        const uom = String(item.unit_of_measure || "").trim();
        const typeOfSupply = String(item.type_of_supply || "").trim();
        if (uom || typeOfSupply) {
          missingStockItemDetails[stockName] = { unit_of_measure: uom, type_of_supply: typeOfSupply };
        }
      }
    } else if (matchedName && matchedName !== stockName) {
      // Fuzzy match found the real item under a slightly different name —
      // correct it on the invoice itself (mutates `invoice` in place, so
      // both the XML this same object later generates AND the caller's
      // own reference reflect the fix) rather than letting validation
      // pass while the wrong name still ships to Tally.
      item.item_name = matchedName;
      renamedItems.push({ from: stockName, to: matchedName });
    }
  }

  return {
    valid: missingLedgers.length === 0 && missingStockItems.length === 0,
    missingLedgers,
    missingStockItems,
    missingStockItemDetails,
    renamedItems
  };
}

function formatValidationError(validation) {
  const parts = [];

  // Missing Ledgers
  if (validation.missingLedgers.length > 0) {
    const ledgerNames = [
      ...new Set(
        validation.missingLedgers
          .map((item) => String(item.ledger || "").trim())
          .filter(Boolean)
      )
    ];

    if (ledgerNames.length > 0) {
      parts.push(`Ledger not present: ${ledgerNames.join(", ")}`);
    }
  }

  // Missing Stock Items
  if (validation.missingStockItems.length > 0) {
    const stockNames = [
      ...new Set(
        validation.missingStockItems
          .map((item) => String(item || "").trim())
          .filter(Boolean)
      )
    ];

    if (stockNames.length > 0) {
      parts.push(`Stock item not present: ${stockNames.join(", ")}`);
    }
  }

  return parts.length > 0
    ? parts.join(" | ")
    : "Invoice failed master data validation";
}

const worker = new Worker(
  SALES_QUEUE_NAME,
  async (job) => {
    const { salesId } = job.data;

    const result = await pool.query(
      `SELECT * FROM ${DB_SCHEMA}.sales_invoice_extractions WHERE id = $1`,
      [salesId]
    );

    const row = result.rows[0];
    if (!row) {
      throw new Error(`Sales invoice ${salesId} not found`);
    }

    // A draft (Save Draft on the Create screen) must never reach Tally, whatever
    // queued it. Pushing a draft moves it to 'pending' first.
    if (row.sync_status === "draft") {
      return { salesId, status: "skipped", reason: "draft" };
    }

    // Booking-specific rows represent a single immutable accounting request.
    // Never issue a second Tally import after ANY connector attempt, including
    // ambiguous errors; an accountant must reconcile the earlier attempt.
    if (row.vehicle_booking_id != null) {
      if (row.sync_status === "success") return { salesId, status: "skipped_already_posted" };
      const attempted = await pool.query(`
        SELECT id FROM ${DB_SCHEMA}.connector_jobs
        WHERE job_type = 'sales_invoice' AND payload->>'invoice_id' = $1
          AND payload->>'company_id' = $2 LIMIT 1
      `, [String(salesId), String(row.company_id)]);
      if (attempted.rowCount) return { salesId, status: "skipped_prior_connector_attempt" };
      const snapshot = typeof row.vehicle_booking_snapshot === "string"
        ? JSON.parse(row.vehicle_booking_snapshot) : row.vehicle_booking_snapshot;
      const v = snapshot?.preview?.vehicle;
      const active = await pool.query(`
        SELECT 1 FROM ${DB_SCHEMA}.bookings
        WHERE id = $1 AND company_id = $2
          AND allocation_status IN ('allocated','approved')
          AND chassis_no = $3 AND batch_no IS NOT DISTINCT FROM $4
      `, [row.vehicle_booking_id, row.company_id, v?.chassis_no, v?.batch_no ?? null]);
      if (!active.rowCount) {
        await pool.query(`UPDATE ${DB_SCHEMA}.sales_invoice_extractions
          SET sync_status = 'failed', error_message = 'Booking allocation changed; reconcile before posting'
          WHERE id = $1`, [salesId]);
        return { salesId, status: "failed" };
      }
    }

    // Read from the row, not job.data — startup recovery re-enqueues with
    // just { salesId }, no rich job payload, so the row is the source of
    // truth for who requested this push.
    const userId = row.user_id;

    if (!userId) {
      throw new Error(`Missing user_id for sales invoice ${salesId}`);
    }

    console.log("[SALES-INVOICE] Processing invoice", {
      salesId,
      userId
    });

    const logCtx = {
      salesId,
      invoiceNo: row.invoice_no,
      companyId: row.company_id
    };

    // Duplicate-in-flight guard now also scoped to the requesting user —
    // without payload->>'requested_by_user_id', an old in-flight job
    // belonging to a DIFFERENT user (e.g. a stale retry from before this
    // invoice was reassigned, or two users independently touching the same
    // invoice_id) could incorrectly block this user's push.
    const existingJobResult = await pool.query(
      `
      SELECT id, status
      FROM ${DB_SCHEMA}.connector_jobs
      WHERE job_type = 'sales_invoice'
        AND payload->>'invoice_id' = $1
        AND payload->>'requested_by_user_id' = $2
        AND status IN ('pending', 'processing')
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [String(salesId), String(userId)]
    );

    if (existingJobResult.rows.length > 0) {
      const existingJob = existingJobResult.rows[0];
      console.log("⚠️ Skipping — connector job already in flight", {
        ...logCtx,
        connectorJobId: existingJob.id,
        connectorJobStatus: existingJob.status
      });

      return {
        salesId,
        status: "skipped_duplicate",
        connectorJobId: existingJob.id
      };
    }

    await pool.query(
      `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = 'processing', updated_at = NOW() WHERE id = $1`,
      [salesId]
    );

    try {
      // The company profile (GST or not, how the Sales type is numbered) must be known from the
      // first sync. Without it the push would guess, so stop here and say what to sync.
      const ready = await checkCompanyReady(row.company_id, { typeName: "Sales", needsGst: true, companyName: row.company_name });
      if (!ready.ok) {
        console.warn("⚠️ Sales invoice not pushed — company profile incomplete", { ...logCtx, problems: ready.problems });
        await pool.query(
          `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2`,
          [JSON.stringify({ message: ready.message, reason: "profile_not_ready" }), salesId]
        );
        return { salesId, status: "failed", error: ready.message };
      }

      // Fixed: sales_ledger / sales_parent_group live in a SEPARATE table,
      // company_sales_ledger_mappings — not company_ledger_mappings (which
      // only has cgst/sgst/igst/tds/cess/rounded_off/purchase_ledger, no
      // sales_ledger column at all). Querying the wrong table meant
      // mapping.sales_ledger was always undefined, and something downstream
      // was silently falling back to a hardcoded "Sales" literal — which
      // doesn't exist in Tally, hence the rejection.
      const mappingResult = await pool.query(
        `SELECT * FROM ${DB_SCHEMA}.company_sales_ledger_mappings WHERE company_id = $1`,
        [row.company_id]
      );

      const mapping = mappingResult.rows[0];
      if (!mapping) {
        throw new Error(`Sales ledger mapping not configured for company ${row.company_id}`);
      }

      console.log("📋 Sales ledger mapping loaded", {
        ...logCtx,
        sales_ledger: mapping.sales_ledger,
        sales_parent_group: mapping.sales_parent_group,
        cgst_ledger: mapping.cgst_ledger,
        sgst_ledger: mapping.sgst_ledger,
        igst_ledger: mapping.igst_ledger,
        tds_ledger: mapping.tds_ledger,
        cess_ledger: mapping.cess_ledger,
        rounded_off_ledger: mapping.rounded_off_ledger
      });

      const invoice = typeof row.raw_json === "string"
        ? JSON.parse(row.raw_json)
        : row.raw_json;

      // SAP-format uploads only: same Needs Review hold as Purchase Excel
      // (a 0 line, or a round off over ₹1) instead of pushing a voucher
      // Tally would accept with a wrong total. Computed live from the
      // invoice's current data, so editing and re-saving it clears the hold.
      if (invoice?.source === SAP_UPLOAD_SOURCE) {
        const problems = checkSapSalesInvoice(invoice);
        if (problems.length) {
          const message = `Needs review: ${problems.join("; ")}`;
          console.warn("⚠️ SAP sales invoice held for review", { ...logCtx, problems });
          await pool.query(
            `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2`,
            [JSON.stringify({ message, review_reasons: problems }), salesId]
          );
          return { salesId, status: "failed", error: message };
        }
      }

      // The mapping's sales_ledger is authoritative, but it can legitimately
      // be blank for a company that never set one (Sales Settings didn't
      // collect it until recently; only Bulk Upload used to fill it in).
      // Fall back to the ledger the user picked on this invoice rather than
      // failing — it still goes through the same existence check in
      // validateSalesInvoice below, so a bad name is caught there.
      if (!mapping.sales_ledger?.trim() && invoice.sales_ledger?.trim()) {
        mapping.sales_ledger = invoice.sales_ledger.trim();
      }

      // Hard guards — the value must never be blank when it's about to be
      // used. A blank sales_ledger previously produced a bare <LEDGERNAME/>
      // in the generated XML, which Tally rejected with a generic/misleading
      // error instead of a clean validation message.
      if (!mapping.sales_ledger?.trim()) {
        throw new Error(
          `Sales ledger mapping is missing for company ${row.company_id}. Select a sales ledger on the invoice, or set one in Sales Settings.`
        );
      }

      if (Number(invoice.tds_amount || 0) > 0 && !mapping.tds_ledger?.trim()) {
        throw new Error(
          `TDS ledger mapping is missing for company ${row.company_id}`
        );
      }

      // Debug visibility — confirms exactly what's being validated against,
      // so a mismatch (wrong column, wrong field name) is obvious in logs
      // rather than showing up only as a silent pass-through to Tally.
      console.log("🔍 Validation inputs", {
        ...logCtx,
        salesLedger: mapping.sales_ledger,
        cgstLedger: mapping.cgst_ledger,
        sgstLedger: mapping.sgst_ledger,
        igstLedger: mapping.igst_ledger,
        tdsLedger: mapping.tds_ledger,
        cessLedger: mapping.cess_ledger,
        roundedOffLedger: mapping.rounded_off_ledger,
        customerLedger: invoice.party_ledger || invoice.customer_name,
        lineItemCount: Array.isArray(invoice.line_items) ? invoice.line_items.length : 0,
        lineItemNames: (invoice.line_items || []).map((i) => i.item_name || i.stock_name || i.name)
      });

      if (row.vehicle_booking_id != null && mapping.sales_ledger !== invoice.sales_ledger) {
        throw new Error("Booking Sales ledger mapping changed after accountant approval");
      }
      const chargeSnapshot = typeof row.vehicle_booking_snapshot === "string"
        ? JSON.parse(row.vehicle_booking_snapshot) : row.vehicle_booking_snapshot;
      const bookingCharges = validateBookingChargeEntries(invoice, row.vehicle_booking_id, chargeSnapshot, mapping);
      if (bookingCharges.length) {
        // Do not silently change the accountant-approved ledger if a mapping
        // or synced master was renamed/deactivated between queue and import.
        const { rows: currentMappings } = await pool.query(`
          SELECT m.charge_type, m.ledger_name
          FROM ${DB_SCHEMA}.vehicle_sales_charge_mappings m
          WHERE m.company_id = $1 AND m.is_active = TRUE
            AND EXISTS (SELECT 1 FROM ${DB_SCHEMA}.all_ledger_details l
              WHERE l.company_id = m.company_id AND l.deleted_at IS NULL
                AND l.ledger_name = m.ledger_name)
        `, [row.company_id]);
        for (const charge of bookingCharges) {
          if (!currentMappings.some(m => m.charge_type === charge.charge_type && m.ledger_name === charge.ledger_name))
            throw new Error("Charge ledger missing or mapping changed after accountant approval: " + charge.charge_type);
        }
      }
      const validation = await validateSalesInvoice(invoice, mapping, row.company_id);
      if (row.vehicle_booking_id != null && validation.renamedItems?.length) {
        throw new Error("Booking stock item changed after approval; fuzzy matching not allowed");
      }

      // Persist any fuzzy-match corrections regardless of whether the
      // overall invoice passed — `invoice` was already mutated in place
      // above, so this just saves it back. Otherwise the fix only lives
      // in this run's memory: the stored raw_json (and therefore the Edit
      // screen, and any future retry's starting point) keeps showing the
      // original wrong name even though this exact push already resolved
      // it, and the correction has to be silently rediscovered every time.
      if (validation.renamedItems?.length) {
        console.log("✏️ Auto-corrected stock item name(s) via fuzzy match", {
          ...logCtx,
          renamed: validation.renamedItems
        });
        await pool.query(
          `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET raw_json = $1, updated_at = NOW() WHERE id = $2`,
          [invoice, salesId]
        );
      }

      if (!validation.valid) {
        const message = formatValidationError(validation);

        console.error("❌ Sales invoice failed master data validation", {
          ...logCtx,
          missingLedgers: validation.missingLedgers,
          missingStockItems: validation.missingStockItems
        });

        // Fold the structured detail into error_message itself as JSON
        // text, rather than a separate validation_result column — that
        // column doesn't exist on this table, so writing to it directly
        // would fail. No schema change needed this way.
        //
        // sync_status distinguishes WHY it failed (ledger vs stock item vs
        // both vs something else) rather than always writing 'failed' —
        // this is what the Review tab's "Missing Ledgers"/"Missing Stock
        // Items" views and their aggregation endpoint filter on. A
        // dedicated 'ledger_and_stock_missing' status exists specifically
        // so an invoice blocked on BOTH doesn't silently look like it's
        // only missing a ledger on the By Invoice status pill — the
        // aggregation endpoint itself already read both arrays out of
        // error_message regardless of this status, but the single-invoice
        // pill only ever showed one half of the problem.
        const syncStatus =
          validation.missingLedgers.length && validation.missingStockItems.length
            ? "ledger_and_stock_missing"
            : validation.missingLedgers.length
            ? "ledger_missing"
            : validation.missingStockItems.length
            ? "stock_missing"
            : "failed";

        await pool.query(
          `
          UPDATE ${DB_SCHEMA}.sales_invoice_extractions
          SET
            sync_status = $1,
            error_message = $2,
            updated_at = NOW()
          WHERE id = $3
          `,
          [
            syncStatus,
            JSON.stringify({
              message,
              validation_stage:
                validation.missingLedgers.length && validation.missingStockItems.length
                  ? "ledger_and_stock_validation"
                  : validation.missingLedgers.length
                  ? "ledger_validation"
                  : "stock_validation",
              missing_ledgers: validation.missingLedgers,
              missing_stock_items: validation.missingStockItems,
              missing_stock_item_details: validation.missingStockItemDetails
            }),
            salesId
          ]
        );

        return { salesId, status: "failed", error: message };
      }

      // Party ledger state consistency — the invoice's own state (from a
      // bulk-upload sheet or manual entry) can genuinely disagree with
      // what's actually registered on the customer's Tally ledger (e.g.
      // sheet says "Madhya Pradesh", the ledger's real registered state is
      // "Maharashtra"). Pushing straight through produces exactly the
      // "Party GST Registration Details" mismatch popup Tally shows
      // interactively — which a queued, unattended push has no way to
      // answer. Flag it for a human decision instead of guessing which one
      // is right.
      // Skipped once a human has already resolved this exact mismatch via
      // /resolve-state-mismatch and explicitly chose to keep the invoice's
      // own state — the ledger's registered state never changes, so
      // re-running this comparison after that choice would flag the exact
      // same "mismatch" forever, permanently blocking the push. Choosing
      // "ledger" instead needs no such flag: it overwrites customer_state
      // to equal the ledger's state, so the comparison naturally passes.
      const partyLedgerName = invoice.party_ledger || invoice.customer_name;
      const ledgerState = await getPartyLedgerState(row.company_id, partyLedgerName);
      const invoiceState = resolveStateName(invoice.customer_state || invoice.state);

      if (
        !invoice._state_mismatch_acknowledged &&
        ledgerState &&
        invoiceState &&
        normalizeStateName(ledgerState) !== normalizeStateName(invoiceState)
      ) {
        console.error("❌ Sales invoice: customer state mismatch between ledger and invoice", {
          ...logCtx,
          ledgerState,
          invoiceState
        });

        await pool.query(
          `
          UPDATE ${DB_SCHEMA}.sales_invoice_extractions
          SET
            sync_status = 'state_mismatch',
            error_message = $1,
            updated_at = NOW()
          WHERE id = $2
          `,
          [
            JSON.stringify({
              message: `Customer state mismatch: ledger says "${ledgerState}", invoice says "${invoiceState}"`,
              ledger_state: ledgerState,
              invoice_state: invoiceState
            }),
            salesId
          ]
        );

        return { salesId, status: "failed", error: "state_mismatch" };
      }

      // Retries only — ask Tally directly whether a Sales voucher with this
      // reference already exists. A prior attempt at this exact invoice may
      // have already succeeded in Tally even though this row's own
      // bookkeeping never recorded that (the classic symptom: Tally returns
      // CREATED=0/ALTERED=0/EXCEPTIONS=1 with no LINEERROR on the repeat
      // push, which reads as a generic failure). Skipped for first-time
      // pushes to avoid an extra connector round-trip on the common path.
      // Not for an alter: the voucher is meant to exist, and marking it
      // "success" here would skip applying the edits.
      const isAlter = row.tally_alter_pending === true && !!row.tally_master_id;
      if (row.vehicle_booking_id == null && !isAlter && Number(row.error_count || 0) > 0) {
        try {
          const existsXml = getSalesVoucherExistsXML(row.company_name, row.invoice_no);
          const existsResponseXml = await sendToTallyViaConnector(
            row.company_id,
            existsXml,
            "sales_duplicate_check",
            userId
          );
          const parsed = parseXML(existsResponseXml);
          const existingVoucher = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.VOUCHER;

          if (existingVoucher) {
            console.log("↩️ Sales invoice already exists in Tally — skipping duplicate push", {
              ...logCtx,
              existingVoucher
            });

            await pool.query(
              `
              UPDATE ${DB_SCHEMA}.sales_invoice_extractions
              SET
                sync_status = 'success',
                error_message = NULL,
                tally_response = $1,
                updated_at = NOW()
              WHERE id = $2
              `,
              [
                "Matched existing Tally voucher during pre-push duplicate check — skipped re-push.",
                salesId
              ]
            );

            // No import response exists on this path, so the print flow gets its
            // voucher ID from the duplicate-check result instead of LASTVCHID.
            if (row.print_requested) {
              const matched = Array.isArray(existingVoucher) ? existingVoucher[0] : existingVoucher;
              const matchedId = String(matched?.MASTERID?._ ?? matched?.MASTERID ?? "").replace(/\D/g, "");
              if (matchedId) {
                await pool.query(
                  `UPDATE ${DB_SCHEMA}.sales_invoice_extractions
                   SET tally_master_id = $1, print_status = 'fetching', print_error = NULL
                   WHERE id = $2`,
                  [matchedId, salesId]
                );
                await safeEnqueueSalesPrint(salesId);
              } else {
                await pool.query(
                  `UPDATE ${DB_SCHEMA}.sales_invoice_extractions
                   SET print_status = 'failed',
                       print_error = 'Tally did not return a voucher ID for the existing invoice'
                   WHERE id = $1`,
                  [salesId]
                );
              }
            }

            return { salesId, status: "success", note: "matched_existing_voucher" };
          }
        } catch (dupCheckError) {
          // The duplicate check itself failing (connector offline, timeout,
          // etc.) should never block a legitimate push — fall through to
          // the normal push flow below.
          console.error("⚠️ Duplicate check failed, proceeding with normal push", {
            ...logCtx,
            error: dupCheckError.message
          });
        }
      }

      // This Tally finds the voucher to alter by its CURRENT date + number, and
      // silently creates a second voucher when either is wrong. So read both
      // live from Tally by master id (the synced copy can be stale, e.g. after
      // an earlier edit changed the date). Never fall back to Create here.
      let alterTarget = null;
      if (isAlter) {
        const fyYear = Number(String(row.invoice_date || "").match(/\d{4}/)?.[0]) || new Date().getFullYear();
        const liveXml = await sendToTallyViaConnector(
          row.company_id,
          getLedgerVoucherByMasterIdXML(
            row.company_name,
            row.tally_master_id,
            `${fyYear - 2}0401`,
            `${fyYear + 1}0331`
          ),
          "sync",
          userId
        );
        const liveVoucher = firstVoucherNode(await parseXMLKeepText(liveXml, ["REFERENCE", "PARTYGSTIN"]));
        const liveNumber = cleanText(liveVoucher?.VOUCHERNUMBER);
        const liveDate = tallyDateToIso(liveVoucher?.DATE); // YYYY-MM-DD
        if (!liveNumber || !/^\d{4}-\d{2}-\d{2}$/.test(liveDate || "")) {
          throw new Error(
            `Cannot update in Tally: voucher ${row.tally_master_id} was not found in Tally (it may have been deleted or cancelled there).`
          );
        }
        alterTarget = {
          voucher_number: liveNumber,
          voucher_date: liveDate.split("-").reverse().join("-")
        };
      }

      // Select Sales batch XML from the verified stock master (same flag
      // introduced for Purchase batch XML). Never trust a caller-supplied flag.
      const sourceLines = invoice.line_items || [];
      const stockNames = [...new Set(sourceLines.map(item =>
        normalizeStockName(item.item_name || item.stock_name || item.name)))];
      const stockRows = await pool.query(
        `SELECT DISTINCT ON (regexp_replace(LOWER(TRIM(item_name)), '\\s+', ' ', 'g'))
            regexp_replace(LOWER(TRIM(item_name)), '\\s+', ' ', 'g') AS stock_key,
            batchwise_enabled, unit
         FROM ${DB_SCHEMA}.stock_group_summary
         WHERE company_id = $1 AND deleted_at IS NULL
           AND regexp_replace(LOWER(TRIM(item_name)), '\\s+', ' ', 'g') = ANY($2::text[])
         ORDER BY regexp_replace(LOWER(TRIM(item_name)), '\\s+', ' ', 'g'), id DESC`,
        [row.company_id, stockNames]
      );
      const masterSettings = new Map(stockRows.rows.map(stock => [stock.stock_key, stock]));
      const salesLines = prepareSalesBatchLines(sourceLines, masterSettings, invoice.godown_name);
      // Only the batch envelope needs these extra company fields.
      let batchCompanyDetails = {};
      if (salesLines.some(item => item.batchwise_enabled === true)) {
        const { rows } = await pool.query(
          `SELECT gstin, state FROM ${DB_SCHEMA}.company_details WHERE company_id = $1 LIMIT 1`,
          [row.company_id]
        );
        batchCompanyDetails = {
          company_gstin: rows[0]?.gstin || "",
          company_state: rows[0]?.state || ""
        };
      }

      // A Manual / "Automatic (Manual Override)" Sales type needs a voucher number. The invoice number
      // from the upload already goes out as the voucher number (sales_generator.py); only an invoice
      // with none, that is not an edit of an existing voucher, gets one from the app.
      const assignedVoucherNumber =
        !String(row.invoice_no || "").trim() && !alterTarget?.voucher_number
          ? await ensureInvoiceVoucherNumber({ table: "sales_invoice_extractions", row, typeName: "Sales" })
          : "";

      let xml = await generateXmlViaQueue("sales", {
        ...invoice,
        ...batchCompanyDetails,
        line_items: salesLines,
        booking_charge_entries: bookingCharges,

        voucher_number: assignedVoucherNumber || undefined,

        company: row.company_name,

        sales_ledger: mapping.sales_ledger,
        sales_parent_group: mapping.sales_parent_group,

        cgst_ledger: mapping.cgst_ledger,
        sgst_ledger: mapping.sgst_ledger,
        igst_ledger: mapping.igst_ledger,

        tds_ledger: mapping.tds_ledger,
        cess_ledger: mapping.cess_ledger,
        rounded_off_ledger: mapping.rounded_off_ledger,

        reference_date: row.invoice_date,
        reference_number: row.invoice_no,
        voucher_type: "Sales Invoice",
        alter_voucher_number: alterTarget?.voucher_number,
        alter_voucher_date: alterTarget?.voucher_date
      });

      console.log("📤 Sales invoice XML generated", logCtx);

      // Final guardrail: check every master the generated XML actually names
      // (per-line ledger overrides, auto round-off, godowns, blank mappings)
      // — the checks above only see the invoice JSON. Anything Tally would
      // reject as "Referenced master is missing" stops here.
      const guard = await guardVoucherXml({ companyId: row.company_id, xml });
      if (!guard.ok) {
        const failure = buildInvoiceFailure(guard);
        console.error("❌ Sales invoice blocked by XML master guard", { ...logCtx, message: failure.message });
        await pool.query(
          `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = $1, error_message = $2, updated_at = NOW() WHERE id = $3`,
          [failure.syncStatus, failure.errorMessage, salesId]
        );
        return { salesId, status: "failed", error: failure.message };
      }
      if (guard.repairs.length) {
        console.log("✏️ Master names repaired to Tally spelling", { ...logCtx, repairs: guard.repairs });
      }
      xml = guard.xml;

      // Routed by company, with userId passed through so
      // resolveConnectorForCompany() can prefer the requesting user's own
      // connector when it's online — but an invited teammate pushing to a
      // shared company still resolves to any active connector for that
      // company, since they may have no connector of their own.
      const connector = await resolveConnectorForCompany(
        row.company_id,
        userId
      );

      if (!connector) {
        throw new Error(
          await getConnectorOfflineMessage(
            row.company_id,
            userId,
            `No active connector found for company ${row.company_id} and user ${userId}`
          )
        );
      }

      console.log("🔗 Sales connector resolved", {
        companyId: row.company_id,
        actingUserId: userId,
        connectorUserId: connector.user_id
      });

      const connectorJob = await createConnectorJob({
        userId: connector.user_id,
        jobType: "sales_invoice",
        requestXml: xml,
        payload: {
          invoice_id: salesId,
          ...(row.vehicle_booking_id != null ? { vehicle_booking_id: row.vehicle_booking_id } : {}),
          company_id: row.company_id,
          invoice_no: row.invoice_no,
          requested_by_user_id: userId
        }
      });

      await pool.query(
        `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = 'pending', updated_at = NOW() WHERE id = $1`,
        [salesId]
      );

      console.log("✅ Sales invoice job created for connector", {
        ...logCtx,
        connectorJobId: connectorJob.id,
        actingUserId: userId,
        connectorUserId: connector.user_id
      });

      return {
        salesId,
        status: 'pending',
        connectorJobId: connectorJob.id
      };

    } catch (error) {
      console.error("❌ Sales invoice failed", { ...logCtx, error: error.message });

      if (isTemporarySalesError(error)) {
        await pool.query(
          `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = 'pending', error_message = $1, updated_at = NOW() WHERE id = $2`,
          [error.message, salesId]
        );
        throw error;
      }

      await pool.query(
        `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2`,
        [error.message, salesId]
      );

      return {
        salesId,
        status: "failed",
        error: error.message
      };
    }
  },
  {
    connection,
    concurrency: 5
  }
);

worker.on("completed", (job) => {
  console.log("[SALES-INVOICE] ✅ Job completed", { jobId: job.id, result: job.returnvalue });
});

worker.on("failed", async (job, error) => {
  console.error("[SALES-INVOICE] ❌ Job failed", { jobId: job?.id, error: error.message });

  if (!job) return;

  const maximumAttempts = Number(job.opts.attempts || 1);
  if (job.attemptsMade < maximumAttempts) return;

  try {
    const { salesId } = job.data;
    await pool.query(
      `UPDATE ${DB_SCHEMA}.sales_invoice_extractions SET sync_status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2`,
      [error.message, salesId]
    );
    console.error("Sales invoice final failure recorded", { salesId });
  } catch (updateError) {
    console.error("Sales invoice final failure update failed", { jobId: job.id, error: updateError.message });
  }
});

worker.on("error", (error) => {
  console.error("[SALES-INVOICE] ❌ Worker error", { error: error.message });
});

/*
====================================
STARTUP RECOVERY

Mirrors pushBank.worker.js / pushVoucher.worker.js's recovery pair. All
three writers of sales_invoice_extractions (the direct push route,
bulkSales.worker.js, bulkSalesV2.worker.js) insert the row and enqueue the
BullMQ job as two separate steps — if the process dies in between (e.g. a
backend restart), the row is left at sync_status 'pending' with no job
ever created for it, silently, forever. This runs on every startup to
self-heal that.
====================================
*/

// 'pending' also means "handed to the connector, waiting for Tally" (set
// right after createConnectorJob above) — those rows still have a live
// connector_jobs entry and their result will arrive via
// processConnectorJobResult. Only rows with NO in-flight connector job were
// actually orphaned by the restart; failing the others threw away pushes
// that were merely waiting on a slow/offline connector.
async function markStalePendingSalesAsFailed() {
  const result = await pool.query(
    `UPDATE ${DB_SCHEMA}.sales_invoice_extractions s
     SET
       sync_status = 'failed',
       error_message = 'Upload interrupted / worker restarted',
       updated_at = NOW()
     WHERE s.sync_status = 'pending'
       AND s.updated_at < NOW() - INTERVAL '5 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM ${DB_SCHEMA}.connector_jobs cj
         WHERE cj.job_type = 'sales_invoice'
           AND cj.payload->>'invoice_id' = s.id::text
           AND cj.status IN ('pending', 'processing', 'unknown')
       )
     RETURNING s.id`
  );
  console.log(`Marked ${result.rowCount} stale pending sales invoices as failed`);
}

async function enqueuePendingSalesJobs() {
  const result = await pool.query(
    `SELECT id, user_id FROM ${DB_SCHEMA}.sales_invoice_extractions
     WHERE sync_status = 'pending'
     ORDER BY id ASC`
  );

  let enqueuedCount = 0;

  for (const row of result.rows) {
    if (!row.user_id) continue; // pre-migration row — no safe way to attribute it, leave for manual cleanup
    const { action } = await safeEnqueueSales(row.id, row.user_id);
    if (action === "enqueued") enqueuedCount++;
  }

  console.log(`Enqueued ${enqueuedCount} of ${result.rowCount} pending sales invoice jobs (rest already queued/active)`);
}

(async () => {
  try {
    await markStalePendingSalesAsFailed();
    await enqueuePendingSalesJobs();
  } catch (error) {
    console.error("Sales invoice startup recovery failed:", error.message);
  }
})();

console.log("✅ Push Sales Invoice BullMQ worker started (using Connector)");

export default worker;