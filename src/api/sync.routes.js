  import express from "express";
    import pool from "../db/index.js";
    import { sendToTallyViaConnector, createConnectorSyncJob, waitForConnectorSyncJob, CONNECTOR_NOT_PICKING_UP_CODE } from "../services/connectorSync.service.js";
    import { LICENCE_INACTIVE_MESSAGE } from "../services/tallyLicence.service.js";
    import { resolveSyncRange } from "../utils/financialYears.js";
    import { resolveUserId } from "../utils/resolveUserId.js";
    import { isTallyConnectorLive, getConnectorOfflineMessage, findLiveConnectorKey, getTallyStatusForKey } from "../services/connectorOwner.service.js";
    import axios from "axios";
    import {
      getCompaniesXML,
        getUnitsXML,
      getLedgersXML,
      getLedgerDetailsXML,
      getGroupSummaryBankXML,
      getLedgerVouchersXML,
      getParentGroupsXML,
      getGroupBalanceXML,
      getAllParentGroupDetailsXML,
      getProfitLossXML,
        getStockGroupSummaryXML,
        getCompanyDefaultGstRateXML,
        getStockGroupGSTXML,
          getAllLedgersXML,
            getPurchaseSalesLedgersXML,
            getCompanyDetailsXML,
            getCompanyGSTDetailsXML,
            getGodownsXML,
            getGodownStockXML,
            getVoucherTypesXML,
            getSalesGroupXML, getPurchaseGroupXML,getSalesInvoiceDetailsXML ,
        
    } from "../services/xmlBuilder.js";
    import { parseXML, parseXMLKeepText } from "../services/parser.js";
import { buildDeliveryNotes } from "../services/voucherUpsert.service.js";
import { parseTallyAmount } from "../utils/tallyAmount.js";
import { computeProfitLoss } from "../services/profitLossCalc.js";
import { adoptPushedLedgerRow } from "../services/masterUpsert.service.js";
import { bulkSyncLedgers } from "../services/bulkLedgerSync.service.js";
import { syncPartyBills, isBillwiseOn } from "../services/partyBills.service.js";
import { deleteRowsMissingFromTally } from "../services/staleRowCleanup.js";
import { getDashboardGroupBalancesXML, parseDashboardGroups, pickGroupBalances } from "../services/groupBalances.service.js";
import { syncPurchaseSalesFromLedgers } from "../services/purchaseSalesLedgers.service.js";
import { rememberGroupResponse, takeGroupResponse } from "../services/groupResponseCache.js";
import { parseVouchersIsolated, recoverCorruptVouchers } from "../services/voucherParse.service.js";
import { isTransientDbError, sleepMs, withDbRetry } from "../utils/transientDbError.js";
    import {
      createAuditLog
    } from "../utils/createAuditLog.js";
  import { syncProfitLossSummary } from "../services/profitLossSummarySync.service.js";
    import { safeEnqueueSync } from "../queues/sync.queue.js";
    import { SYNC_STEP_COUNT, SYNC_STEP_LABELS } from "../config/syncSteps.js";



const router = express.Router();

/* ===================================================
  AUTH GUARD — single source of truth for every route.
  NEVER trust req.headers['x-user-id'] — that header is
  fully client-controlled and lets any caller impersonate
  any other user. Always resolve identity server-side via
  resolveUserId(req) (session/JWT/etc).
=================================================== */
async function requireUser(req, res) {
  const userId = await resolveUserId(req);
  if (!userId) {
    res.status(401).json({ status: "error", message: "Unauthenticated" });
    return null;
  }
  return userId;
}

/* ===================================================
  DELAY UTILITY
=================================================== */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ===================================================
  ALLOWED TABLES (SQL INJECTION PROTECTION)
=================================================== */
const allowedTables = [
  "app_test.companies",
  "app_test.ledgers",
  "app_test.sundry_creditors",
  "app_test.sundry_debtors",
  "app_test.bank_accounts",
  "app_test.vouchers",
  "app_test.parent_groups",
  "app_test.group_balances",
  "app_test.all_parent_groups",
  "app_test.profit_loss",
  "app_test.stock_group_summary",
  "app_test.sales_items",
  "app_test.units",
  "app_test.all_ledger_details",
  "app_test.profit_loss_summary",
  "app_test.company_details",
  "app_test.godown_details",
  "app_test.voucher_types"
];

/* ===================================================
  HELPER FUNCTIONS
=================================================== */
// Stock item tags that must stay text: parseXML would turn a part no or
// batch name like "00123" into the number 123.
const STOCK_ITEM_TEXT_TAGS = ["NAME", "ALIAS", "PARTNUMBER", "PARTNOOUT", "MAILINGOUT", "BATCHNAME", "GODOWNNAME"];

const toList = (value) => {
  if (value === null || value === undefined || value === "") return [];
  return Array.isArray(value) ? value : [value];
};

// One stock item's BATCHALLOCATIONS.LIST -> [{ batch_name, godown_name, ... }].
// Quantities come as "10 Nos" and rates as "100.00/Nos", so parseFloat keeps
// the number. Values are flipped like the item's closing value, since Tally
// exports stock value as negative.
const extractBatches = (item) =>
  toList(item?.["BATCHALLOCATIONS.LIST"])
    .filter((b) => b && typeof b === "object")
    .map((b) => ({
      batch_name: clean(b.BATCHNAME) || null,
      godown_name: clean(b.GODOWNNAME) || null,
      opening_qty: parseFloat(b.OPENINGBALANCE) || 0,
      opening_value: (parseFloat(b.OPENINGVALUE) || 0) * -1,
      opening_rate: parseFloat(b.OPENINGRATE) || 0,
      mfg_date: clean(b.MFDON) || null,
      expiry: clean(b.EXPIRYPERIOD) || null,
    }))
    .filter((b) => b.batch_name || b.godown_name);

const clean = (value) => {
  if (value === null || value === undefined) return null;
  return String(value)
    .replace(/&#13;&#10;|\r|\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
};

/* ===================================================
  TALLY AMOUNTS — signed, negative = Dr, positive = Cr
  ---------------------------------------------------
  Tally normally sends a plain signed number ("-9302.13", which
  fast-xml-parser hands back as a number), but formatted values also
  occur: Indian grouping ("-1,23,456.00"), an explicit side
  ("1,234.00 Dr"), or a forex amount ("-$100.00 @ ₹80.00/$ = -₹8000.00",
  where the LAST figure is the base-currency amount). The old parsers
  split on commas/symbols and kept only the last chunk, so
  "-1,23,456.00" became +456 — wrong size AND side.
=================================================== */
// parseTallyAmount lives in utils/tallyAmount.js so it can be unit-tested.

// Dr/Cr follows the sign of the amount Tally sent — never a fixed side.
// A zero balance has no side, so it stores NULL instead of "Cr".
const balanceTypeOf = (amount) => {
  const n = Number(amount);
  if (!Number.isFinite(n) || Math.abs(n) < 0.005) return null;
  return n < 0 ? "Dr" : "Cr";
};

const cleanBalance = parseTallyAmount;
const parseAmount = parseTallyAmount;

/* ===================================================
  COMPANY ID HELPER
=================================================== */
async function getCompanyId(userId, company, client = null, requestedCompanyId = null) {
  const dbClient = client || pool;

  // When the caller already knows the exact company_id (e.g. the sync
  // worker, which gets it straight from the /manual-auto request that
  // kicked off the job), trust that instead of re-resolving by name.
  // Company names are NOT unique — duplicate `companies` rows can exist
  // from repeated connector re-pairings — so a name-only lookup can
  // silently resolve to a different row than the one the user actually
  // selected, leaving that row's data (group_balances, stock summary,
  // etc.) stuck under an id the UI never reads from. Ownership is still
  // verified by the caller via userOwnsCompany() right after this.
  if (requestedCompanyId) {
    const result = await dbClient.query(
      `SELECT id FROM app_test.companies WHERE id = $1`,
      [requestedCompanyId]
    );
    return result.rows[0]?.id || null;
  }

  const result = await dbClient.query(
    `
    SELECT c.id
    FROM app_test.companies c
    JOIN app_test.connector_pairing_tokens cpt
      ON cpt.company_id = c.id
    WHERE cpt.user_id = $1
      AND cpt.is_used = TRUE
      AND c.name = $2
    ORDER BY c.id DESC
    LIMIT 1
    `,
    [userId, company]
  );
  return result.rows[0]?.id || null;
}

/* ===================================================
  OWNERSHIP HELPER — does this user own/have a paired
  connector for this company? Used to gate every
  company-scoped sync route so one authenticated user
  cannot pull or push data through another user's
  connector/company pairing just by knowing (or guessing)
  a company name.

  ASSUMPTION: app_test.connector_pairing_tokens has
  (user_id, company_id, is_used). This mirrors the
  join already used successfully in /manual-auto.
=================================================== */
async function userOwnsCompany(userId, companyId, client = null) {
  const dbClient = client || pool;
  const result = await dbClient.query(
    `
    SELECT 1
    FROM app_test.connector_pairing_tokens
    WHERE user_id = $1
      AND company_id = $2
      AND is_used = TRUE
    LIMIT 1
    `,
    [userId, companyId]
  );
  return result.rows.length > 0;
}

/* ===================================================
  SYNC RATE LIMIT — once per 5 minutes, per company (shared by all
  members, since they all sync through the same admin connector / one Tally)
  No rate limit of any kind existed on /manual or /manual-auto before
  this — a user could spam "Sync Now" repeatedly, each click creating a
  brand-new job_logs row/BullMQ job (safeEnqueueSync's dedup can't help
  here since jobId is derived from the fresh jobLogId every time). This
  reuses the exact { throttled, retryAfterSeconds } shape already
  established for the OTP resend cooldown (otp.service.js's
  sendSignupOtp) for consistency, rather than inventing a new response
  shape for the same kind of cooldown.
=================================================== */
const SYNC_COOLDOWN_SECONDS = 5 * 60;

async function checkSyncCooldown(companyId) {
  const recent = await pool.query(
    `
    SELECT created_at
    FROM app_test.job_logs
    WHERE job_type = 'manual_sync'
      AND (payload->>'companyId')::int = $1
      AND COALESCE(error_message, '') <> $2
    ORDER BY created_at DESC
    LIMIT 1
    `,
    [companyId, LICENCE_INACTIVE_MESSAGE]
  );

  if (!recent.rows[0]) return { throttled: false };

  const elapsedSeconds = (Date.now() - new Date(recent.rows[0].created_at).getTime()) / 1000;
  if (elapsedSeconds < SYNC_COOLDOWN_SECONDS) {
    return { throttled: true, retryAfterSeconds: Math.ceil(SYNC_COOLDOWN_SECONDS - elapsedSeconds) };
  }
  return { throttled: false };
}

// Fail fast instead of queueing a sync that can't run: with the connector
// off, the job would just sit pending until the staleness sweep fails it.
// For accountants/staff this also emails the admin (see isTallyConnectorLive).
async function rejectIfConnectorOffline(res, companyId, userId) {
  if (await isTallyConnectorLive(companyId, userId)) return false;

  res.status(409).json({
    status: "error",
    code: "CONNECTOR_OFFLINE",
    message: await getConnectorOfflineMessage(
      companyId,
      userId,
      "Tally connector is not running. Please open the connector (and Tally) and try syncing again."
    )
  });
  return true;
}

/* ===================================================
  STABLE FALLBACK GUID
=================================================== */
const generateFallbackGuid = (company, uniqueValue, type) => {
  return `${type}_${company}_${uniqueValue}`
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .toLowerCase()
    .slice(0, 250);
};

// Tally's own GUID (uuid + hex master-id suffix), as opposed to the
// fallback identity generateFallbackGuid() builds when Tally omits GUID.
// Only real Tally GUIDs are permanent across edits (ALTERID moves, GUID
// doesn't) — a fallback GUID is derived from date/type/number and changes
// if any of those are edited in Tally, so it's not safe to use as the
// "was this voucher deleted?" identity. The voucher-sync soft-delete below
// only ever diffs/touches rows matching this pattern.
const REAL_TALLY_GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]+$/i;

// The Tally company part of a real GUID (its first 36 chars), or null for a
// fallback/missing GUID.
const tallyCompanyGuidPrefix = (guid) =>
  guid && REAL_TALLY_GUID_PATTERN.test(guid) ? String(guid).slice(0, 36).toLowerCase() : null;

/* ===================================================
  UPSERT FUNCTION (PRODUCTION-SAFE)
=================================================== */
let ignoredSameGuid = 0;
let ignoredDifferentGuid = 0;
let guidSourceChanged = 0;

async function upsertRecord(tableName, guid, masterId, alterId, data, columns, client = null, { forceOverwrite = false } = {}) {
  if (!allowedTables.includes(tableName)) {
    throw new Error(`Invalid table name: ${tableName}`);
  }

  let finalGuid = guid;
  if (!finalGuid && tableName !== "app_test.profit_loss") {
    const companyIndex = columns.indexOf("company_name");
    const nameIndex = columns.indexOf("name") !== -1 ? columns.indexOf("name") :
      (columns.indexOf("ledger_name") !== -1 ? columns.indexOf("ledger_name") : -1);
    const uniqueValue = nameIndex !== -1 && data[nameIndex] ? data[nameIndex] :
      (columns.indexOf("group_name") !== -1 ? data[columns.indexOf("group_name")] : "unknown");
    finalGuid = generateFallbackGuid(data[companyIndex] || "unknown", uniqueValue, tableName.replace("app_test.", ""));
    console.log(`⚠️ Generated stable fallback GUID for ${tableName}: ${finalGuid}`);
  }

  if (!finalGuid) {
    console.log(`⚠️ Missing GUID for ${tableName}`);
    return { action: "skipped", reason: "no_guid" };
  }

  const dbClient = client || pool;

  const companyIdIndex = columns.indexOf("company_id");
  const hasCompanyIdColumn = companyIdIndex !== -1;
  const companyId = hasCompanyIdColumn ? data[companyIdIndex] : null;

  let existing = { rows: [] };

  if (masterId && (hasCompanyIdColumn ? companyId : true)) {
    existing = hasCompanyIdColumn
      ? await dbClient.query(
          `SELECT id, guid, master_id, alter_id FROM ${tableName} WHERE master_id = $1 AND company_id = $2`,
          [masterId, companyId]
        )
      : await dbClient.query(
          `SELECT id, guid, master_id, alter_id FROM ${tableName} WHERE master_id = $1`,
          [masterId]
        );

    // MASTERIDs are only unique within ONE Tally company. A real Tally GUID
    // is "<company GUID>-<master id hex>", so a row whose GUID carries a
    // different company prefix is a different master that merely shares the
    // number (e.g. data synced from an earlier Tally company of the same
    // name). Matching it used to make the upsert treat the new master as an
    // older version of the old one and skip it ("alter_id_not_newer"), so
    // the new ledger was never stored at all.
    const incomingPrefix = tallyCompanyGuidPrefix(finalGuid);
    if (incomingPrefix) {
      existing = {
        rows: existing.rows.filter((row) => {
          const rowPrefix = tallyCompanyGuidPrefix(row.guid);
          return !rowPrefix || rowPrefix === incomingPrefix;
        })
      };
    }
  }

  if (existing.rows.length === 0 && (hasCompanyIdColumn ? companyId : true)) {
    existing = hasCompanyIdColumn
      ? await dbClient.query(
          `SELECT id, guid, master_id, alter_id FROM ${tableName} WHERE guid = $1 AND company_id = $2`,
          [finalGuid, companyId]
        )
      : await dbClient.query(
          `SELECT id, guid, master_id, alter_id FROM ${tableName} WHERE guid = $1`,
          [finalGuid]
        );
  }

  if (existing.rows.length === 0 && !hasCompanyIdColumn && columns.includes("name")) {
    const nameIndex = columns.indexOf("name");
    const nameValue = data[nameIndex];
    existing = await dbClient.query(
      `SELECT id, guid, master_id, alter_id FROM ${tableName} WHERE name = $1`,
      [nameValue]
    );
  }

  if (existing.rows.length === 0) {
    const totalColumns = 3 + columns.length;
    const placeholders = Array.from({ length: totalColumns }, (_, i) => `$${i + 1}`).join(", ");
    const values = [finalGuid, masterId || null, alterId || 0, ...data];

    const query = `
      INSERT INTO ${tableName}
      (guid, master_id, alter_id, ${columns.join(", ")}, created_at, updated_at)
      VALUES (${placeholders}, NOW(), NOW())
    `;
    await dbClient.query(query, values);
    return { action: "inserted" };
  }

  const dbGuid = existing.rows[0]?.guid;
  const dbMasterId = existing.rows[0]?.master_id;
  const dbAlterId = Number(existing.rows[0]?.alter_id || 0);
  const newAlterId = Number(alterId || 0);

  const isSameMaster = String(masterId || "") === String(dbMasterId || "");
  const guidChanged = dbGuid !== finalGuid;

  const ledgerName = columns.includes("ledger_name")
    ? data[columns.indexOf("ledger_name")]
    : (columns.includes("name") ? data[columns.indexOf("name")] : "unknown");

  // Balance-snapshot tables (group_balances, bank_accounts) opt out of all
  // of this: alter_id only advances when a Tally MASTER record (the Group/
  // Ledger definition) is edited, not when a new voucher changes its
  // computed opening/closing balance. Gating on it here meant every sync
  // after the first silently discarded the fresh balance forever, freezing
  // the dashboard's Sales/Purchase/Stock/Debtors/Creditors/Bank cards at
  // whatever the first sync happened to write. These are point-in-time
  // snapshots, not versioned master data — always take the latest number.
  if (!forceOverwrite) {
    if (isSameMaster && guidChanged) {
      guidSourceChanged++;
      if (newAlterId < dbAlterId) {
        ignoredDifferentGuid++;
        return { action: "ignored", reason: "guid_changed_old_alterid" };
      }
    } else if (newAlterId <= dbAlterId) {
      const ignoreReason = guidChanged ? "guid_changed_but_different_master" : "alter_id_not_newer";
      if (dbGuid === finalGuid) ignoredSameGuid++;
      else ignoredDifferentGuid++;
      return { action: "ignored", reason: ignoreReason, dbAlterId, newAlterId };
    }
  }

  const setClause = columns.map((col, i) => `${col} = $${i + 1}`).join(", ");
  const updateValues = [...data, finalGuid, masterId, newAlterId, existing.rows[0].id];

  await dbClient.query(
    `
    UPDATE ${tableName}
    SET
      ${setClause},
      guid = $${columns.length + 1},
      master_id = $${columns.length + 2},
      alter_id = $${columns.length + 3},
      updated_at = NOW()
    WHERE id = $${columns.length + 4}
    `,
    updateValues
  );

  return { action: "updated", oldAlterId: dbAlterId, newAlterId, guidChanged };
}

// Master-level counterpart of the voucher soft-delete below: the ledger and
// stock-item syncs fetch Tally's FULL list (no date/alter-id filter), so a
// row this company has in the DB but Tally didn't just send was deleted
// (or renamed away) in Tally. Mark it deleted_at rather than DELETE, and
// clear the mark on anything that reappeared. `syncedNames` holds clean()ed,
// lowercased names; the DB side gets the same whitespace normalisation.
// Never runs on an empty list, so a bad/empty Tally response can't be read
// as "everything was deleted". tableName/nameColumn are fixed literals from
// the two callers, still checked against allowedTables.
//
// `syncedGuids` (ledgers only — stock_group_summary has no guid column):
// lowercased real Tally GUIDs from this sync. When given, a row with a real
// GUID is matched by GUID, not name — so a same-named master left over from
// an earlier Tally company (different GUID prefix) is retired instead of
// showing up as a duplicate. Rows with a fallback/missing GUID still match
// by name.
async function syncMasterSoftDelete(client, tableName, nameColumn, companyId, syncedNames, syncedGuids = null) {
  if (!allowedTables.includes(tableName)) {
    throw new Error(`Invalid table name: ${tableName}`);
  }
  if (!companyId || syncedNames.size === 0) {
    return { softDeleted: 0, restored: 0 };
  }

  const names = [...syncedNames];
  const guids = syncedGuids && syncedGuids.size > 0 ? [...syncedGuids] : null;
  const normalized = `regexp_replace(LOWER(TRIM(${nameColumn})), '\\s+', ' ', 'g')`;
  const realGuid = `COALESCE(guid, '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]+$'`;
  // "Tally still has this row" — by GUID when we have GUIDs, else by name.
  const stillInTally = guids
    ? `(LOWER(guid) = ANY($3::text[]) OR (NOT (${realGuid}) AND ${normalized} = ANY($2::text[])))`
    : `(${normalized} = ANY($2::text[]))`;
  const params = guids ? [companyId, names, guids] : [companyId, names];

  const restoredResult = await client.query(
    `UPDATE ${tableName}
        SET deleted_at = NULL, updated_at = NOW()
      WHERE company_id = $1
        AND deleted_at IS NOT NULL
        AND ${stillInTally}`,
    params
  );

  const deletedResult = await client.query(
    `UPDATE ${tableName}
        SET deleted_at = NOW()
      WHERE company_id = $1
        AND deleted_at IS NULL
        AND NOT ${stillInTally}
      RETURNING ${nameColumn}`,
    params
  );

  if (deletedResult.rowCount > 0) {
    console.log(
      `🗑️ ${tableName}: soft-deleted ${deletedResult.rowCount} row(s) no longer in Tally for company ${companyId}`,
      deletedResult.rows.slice(0, 20).map((r) => r[nameColumn])
    );
  }

  return { softDeleted: deletedResult.rowCount, restored: restoredResult.rowCount };
}

function logUpsertSummary() {
  console.log("\n📊 UPSERT SUMMARY STATISTICS:");
  console.log(`  - GUID source changes: ${guidSourceChanged}`);
  console.log(`  - Ignored (same GUID, older alter_id): ${ignoredSameGuid}`);
  console.log(`  - Ignored (different GUID, different master): ${ignoredDifferentGuid}`);
}

/* ===================================================
  HEALTH API
=================================================== */
// Real answer, not a stub: is the connector device online, and does Tally
// answer on its machine? ?company_id=<id> scopes it to that company's connector.
router.get("/health", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const companyId = Number(req.query.company_id) || null;
    const live = await findLiveConnectorKey(userId, companyId);

    if (!live) {
      return res.status(200).json({
        status: "success",
        message: "Connector is offline",
        services: { api: "running", connector: "offline", tally: "unknown", licence: "unknown" },
        timestamp: new Date()
      });
    }

    const { tally_connected, tally_checked_at, tally_licensed, tally_licence_checked_at } = await getTallyStatusForKey(live.api_key_id);
    const tally = tally_connected === true ? "connected" : tally_connected === false ? "disconnected" : "unknown";
    // active = licensed, inactive = Educational mode, unknown = connector could not tell (never "inactive" by default)
    const licence = tally_licensed === true ? "active" : tally_licensed === false ? "inactive" : "unknown";

    return res.status(200).json({
      status: "success",
      message:
        tally === "connected" && licence === "inactive" ? "Tally is connected but its licence is not active (Educational mode)" :
        tally === "connected" ? "Tally is connected" :
        tally === "disconnected" ? "Connector is online but Tally is not running" :
        "Connector is online; Tally status unknown",
      services: { api: "running", connector: "online", tally, licence },
      machine_id: live.machine_id,
      tally_checked_at,
      licence_checked_at: tally_licence_checked_at,
      timestamp: new Date()
    });
  } catch (err) {
    return res.status(503).json({
      status: "error",
      message: "Could not determine connector status",
      services: { api: "running", connector: "unknown", tally: "unknown", licence: "unknown" },
      error: err.message,
      timestamp: new Date()
    });
  }
});

/* ===================================================
  COMPANY SYNC — discovery, routed through the same
  connector-job queue as every other sync.
=================================================== */
router.get("/companies", async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    await client.query("BEGIN");

    const xml = getCompaniesXML();
    const responseXML = await discoverCompaniesViaConnector(userId, xml);
    const parsed = await parseXML(responseXML);

    const collection =
      parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.COMPANY ||
      parsed?.ENVELOPE?.BODY?.DATA?.TALLYMESSAGE?.COMPANY || [];
    const list = Array.isArray(collection) ? collection : collection ? [collection] : [];

    let inserted = 0, updated = 0, ignored = 0;
    const uniqueCompanies = new Map();

    for (const item of list) {
      const name = clean(
        item?.$?.NAME || item?.["@NAME"] || item?.NAME ||
        item?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME
      );
      if (!name) continue;
      if (!uniqueCompanies.has(name)) uniqueCompanies.set(name, item);
    }

    for (const [name, item] of uniqueCompanies) {
      const originalGuid = item?.GUID || item?.$?.GUID || null;
      const guid = originalGuid || generateFallbackGuid(name, name, "company");
      const masterId = item?.MASTERID || item?.$?.MASTERID || null;
      const alterId = item?.ALTERID || item?.$?.ALTERID || null;
      const financial_year_start = item?.STARTINGFROM ? String(item.STARTINGFROM).slice(0, 4) : null;
      const financial_year_end = item?.ENDINGAT ? String(item.ENDINGAT).slice(0, 4) : null;

      const result = await upsertRecord(
        "app_test.companies", guid, masterId, alterId,
        [name, financial_year_start, financial_year_end],
        ["name", "financial_year_start", "financial_year_end"],
        client
      );

      if (result.action === "inserted") inserted++;
      else if (result.action === "updated") updated++;
      else ignored++;
    }

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "connector",
      message: "Companies synced successfully",
      summary: { inserted, updated, ignored, total: uniqueCompanies.size },
      data: Array.from(uniqueCompanies.entries()).map(([name, item]) => ({
        name,
        guid: item?.GUID || item?.$?.GUID || null,
        master_id: item?.MASTERID || item?.$?.MASTERID || null,
        alter_id: item?.ALTERID || item?.$?.ALTERID || null,
        financial_year_start: item?.STARTINGFROM ? String(item.STARTINGFROM).slice(0, 4) : null,
        financial_year_end: item?.ENDINGAT ? String(item.ENDINGAT).slice(0, 4) : null
      }))
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.log("❌ COMPANY SYNC ERROR:", err.message);
    if (err.message?.startsWith("No connector pairing found")) {
      return res.status(400).json({
        status: "error",
        message: "No paired connector found for this user. Pair a connector before syncing companies."
      });
    }
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    client.release();
  }
});

/* ===================================================
  LEDGERS SYNC
=================================================== */
router.get("/ledgers", async (req, res) => {
  const company = req.query.company;
  if (!company) {
    return res.status(400).json({ status: "error", message: "company query parameter required" });
  }

  const client = await pool.connect();
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    await client.query("BEGIN");

    const companyId = await getCompanyId(userId, company, client, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, client);
    if (!owns) {
      await client.query("ROLLBACK");
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getLedgersXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    const collection = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION;
    if (!collection) throw new Error("No ledger collection found");

    const ledgerNames = [];

    function cleanLedgerName(name) {
      return String(name)
        .replace(/&#13;&#10;/g, " ").replace(/&#13;/g, " ").replace(/&#10;/g, " ")
        .replace(/\r\n/g, " ").replace(/\r/g, " ").replace(/\n/g, " ")
        .replace(/\u200B/g, "").replace(/\u200C/g, "").replace(/\u200D/g, "")
        .replace(/\u00A0/g, " ").replace(/\uFEFF/g, "")
        .replace(/\u2028/g, " ").replace(/\u2029/g, " ")
        .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
        .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/\s+/g, " ").replace(/\s+,/g, ",").trim();
    }

    function extractNames(obj) {
      if (!obj) return;
      if (Array.isArray(obj)) { obj.forEach(extractNames); return; }
      if (typeof obj === "object") {
        if (obj.NAME) {
          let ledgerName = typeof obj.NAME === "object" ? obj.NAME?._ || null : String(obj.NAME).trim();
          if (ledgerName && ledgerName !== "[object Object]") {
            ledgerName = cleanLedgerName(ledgerName);
            if (ledgerName) ledgerNames.push(ledgerName);
          }
        }
        Object.values(obj).forEach(extractNames);
      }
    }

    extractNames(collection);
    const uniqueLedgers = [...new Set(ledgerNames)];

    let inserted = 0, updated = 0;
    const failedLedgers = [];

    for (let i = 0; i < uniqueLedgers.length; i++) {
      const ledgerName = uniqueLedgers[i];
      const savepointName = `sp_ledger_${i}`;
      await client.query(`SAVEPOINT ${savepointName}`);

      try {
        let guid = null;
        let gstNumber = null;
        let isBillwise = false;

        // getLedgerDetailsXML escapes the name itself; pass it raw.
        const detailsXML = getLedgerDetailsXML(company, ledgerName);
        const detailsResponse = await sendToTallyViaConnector(companyId, detailsXML, "sync", userId);

        if (
          detailsResponse &&
          !detailsResponse.includes("<ERRORMSG>") &&
          !detailsResponse.includes("Unknown Request") &&
          !detailsResponse.includes("<STATUS>0</STATUS>")
        ) {
          const detailsParsed = await parseXML(detailsResponse);

          let ledger =
            detailsParsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.LEDGER ||
            detailsParsed?.ENVELOPE?.BODY?.DATA?.TALLYMESSAGE?.LEDGER ||
            detailsParsed?.ENVELOPE?.BODY?.DATA?.LEDGER;

          if (Array.isArray(ledger)) ledger = ledger[0];

          if (ledger?.GUID) {
            guid = typeof ledger.GUID === "object" ? ledger.GUID?._ || null : String(ledger.GUID).trim();
            gstNumber = ledger?.PARTYGSTIN
              ? (typeof ledger.PARTYGSTIN === "object" ? ledger.PARTYGSTIN?._ || null : String(ledger.PARTYGSTIN).trim())
              : null;
            isBillwise = isBillwiseOn(ledger?.ISBILLWISEON);

            if (!gstNumber) {
              gstNumber =
                ledger?.["LEDGSTREGDETAILS.LIST"]?.GSTIN ||
                ledger?.["LEDGSTREGDETAILS.LIST"]?.REGISTRATIONNUMBER ||
                ledger?.["LEDGSTREGDETAILS.LIST"]?.GSTREGISTRATIONNUMBER ||
                null;
            }
          }
        }

        if (!guid) {
          await client.query(`RELEASE SAVEPOINT ${savepointName}`);
          failedLedgers.push({ name: ledgerName, reason: "No GUID returned from Tally" });
          continue;
        }

        const result = await upsertRecord(
          "app_test.ledgers", guid, null, null,
          [companyId, company, ledgerName, gstNumber, isBillwise],
          ["company_id", "company_name", "name", "gst_number", "is_billwise"],
          client
        );

        await client.query(`RELEASE SAVEPOINT ${savepointName}`);

        if (result.action === "inserted") inserted++;
        else if (result.action === "updated") updated++;

      } catch (err) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        await client.query(`RELEASE SAVEPOINT ${savepointName}`);
        failedLedgers.push({ name: ledgerName, reason: err.message, code: err.code });
      }
    }

    await client.query("COMMIT");

    // Outstanding bills ride along with the ledger sync; a failure here must
    // not fail the ledgers that were just saved.
    let bills = null;
    const warnings = [];
    try {
      bills = await syncPartyBills(companyId, company, userId);
    } catch (err) {
      console.log("⚠️ PARTY BILLS SYNC FAILED:", err.message);
      warnings.push(`Outstanding bills were not synced: ${err.message}`);
    }

    return res.status(200).json({
      status: "success",
      company,
      summary: {
        total_found: uniqueLedgers.length,
        inserted,
        updated,
        failed: failedLedgers.length,
        first_failure: failedLedgers[0] || null,
        bills_synced: bills ? bills.count : null
      },
      ...(warnings.length ? { warnings } : {})
    });

  } catch (err) {
    await client.query("ROLLBACK");
    console.log("❌ LEDGER SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    client.release();
  }
});

/* ===================================================
  BANK ACCOUNTS SYNC
=================================================== */
router.get("/group-summary-bank", async (req, res) => {
  const company = req.query.company;
  if (!company) {
    return res.status(400).json({ status: "error", message: "company query parameter required" });
  }

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getGroupSummaryBankXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    const collection = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.LEDGER || [];
    const list = Array.isArray(collection) ? collection : [collection];

    let inserted = 0, updated = 0, ignored = 0;
    // Every ledger Tally returned, so rows it no longer returns can be removed after the upsert.
    const seenGuids = [];
    const seenMasterIds = [];

    for (const ledger of list) {
      const ledgerName = clean(
        ledger?.$?.NAME ||
        ledger?.["@NAME"] ||
        ledger?.NAME ||
        ledger?.MAILINGNAME ||
        ledger?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME
      );
      if (!ledgerName) continue;

      const originalGuid = ledger?.GUID || ledger?.$?.GUID || null;
      const guid = originalGuid || generateFallbackGuid(company, ledgerName, "bank");
      const masterId = ledger?.MASTERID || ledger?.$?.MASTERID || null;
      seenGuids.push(guid);
      if (masterId) seenMasterIds.push(masterId);
      const alterId = ledger?.ALTERID || ledger?.$?.ALTERID || null;
      const parentGroup = clean(ledger?.PARENT || ledger?.$?.PARENT || "")?.replace(/&#4;/g, "").trim() || "Bank Accounts";

      const openingBalance = cleanBalance(ledger?.OPENINGBALANCE);
      const closingBalance = cleanBalance(ledger?.CLOSINGBALANCE);
      const odLimit = cleanBalance(ledger?.ODLIMIT);
      const email = clean(ledger?.EMAIL || ledger?.LEDGEREMAIL);
      const phoneNumber = clean(ledger?.PHONE || ledger?.PHONENUMBER || ledger?.LEDGERPHONE);
      const primaryPhoneNumber = clean(ledger?.MOBILE || ledger?.MOBILENUMBER || ledger?.LEDGERMOBILE);
      const gstNumber = clean(ledger?.PARTYGSTIN || ledger?.GSTIN);
      const openingBalanceType = balanceTypeOf(openingBalance);
      const closingBalanceType = balanceTypeOf(closingBalance);

      const result = await upsertRecord(
        "app_test.bank_accounts", guid, masterId, alterId,
        // See upsertRecord's forceOverwrite comment — this is a balance
        // snapshot (opening/closing), not versioned master data.
        [
          companyId, company, ledgerName, parentGroup,
          clean(ledger?.BANKACCHOLDERNAME || ledger?.ACHOLDERNAME || ledger?.BankAccHolderName),
          clean(ledger?.BANKACCOUNTNUMBER || ledger?.BANKACCOUNTNO || ledger?.ACCOUNTNUMBER || ledger?.BANKDETAILS),
          clean(ledger?.IFSCCODE || ledger?.IFSCODE),
          clean(ledger?.SWIFTCODE),
          clean(ledger?.BANKNAME),
          clean(ledger?.BANKBRANCHNAME || ledger?.BRANCHNAME),
          Array.isArray(ledger?.["ADDRESS.LIST"]?.ADDRESS)
            ? ledger["ADDRESS.LIST"].ADDRESS.map(a => clean(a)).filter(Boolean).join(", ")
            : clean(ledger?.["ADDRESS.LIST"]?.ADDRESS),
          clean(ledger?.STATENAME || ledger?.LEDSTATENAME || ledger?.STATE),
          clean(ledger?.COUNTRYNAME),
          clean(ledger?.PINCODE),
          gstNumber,
          openingBalance, closingBalance, openingBalanceType, closingBalanceType,
          email, phoneNumber, primaryPhoneNumber, odLimit
        ],
        [
          "company_id", "company_name", "ledger_name", "parent_group",
          "account_holder_name", "account_number", "ifsc_code", "swift_code",
          "bank_name", "branch", "address", "state", "country", "pincode",
          "gst_number", "opening_balance", "closing_balance",
          "opening_balance_type", "closing_balance_type",
          "email", "phone_number", "primary_phone_number", "od_limit"
        ],
        client,
        { forceOverwrite: true }
      );

      if (result.action === "inserted") inserted++;
      else if (result.action === "updated") updated++;
      else ignored++;
    }

    // Same transaction: if anything above failed we roll back and nothing is deleted.
    const cleanup = await deleteRowsMissingFromTally(
      client, "app_test.bank_accounts", companyId, seenGuids, seenMasterIds
    );
    if (cleanup.deleted > 0) {
      console.log(`🧹 BANK ACCOUNTS: removed ${cleanup.deleted} ledger(s) Tally no longer returns:`, cleanup.removed);
    }

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Bank accounts synced successfully",
      company,
      summary: { inserted, updated, ignored, removed: cleanup.deleted, total: list.length }
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ BANK ACCOUNTS ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  VOUCHER SYNC
=================================================== */
router.get("/voucher-sync", async (req, res) => {
  const startTime = Date.now();
  const company = req.query.company;
  const fromDate = req.query.fromDate;
  const toDate = req.query.toDate;
  const voucherType = req.query.voucherType;
  const party = req.query.party;

  if (!company || !fromDate || !toDate) {
    await createAuditLog({
      action: "SYNC_VALIDATION_FAILED",
      entity: "voucher-sync",
      metadata: { company, fromDate, toDate },
      logType: "ERROR"
    });
    return res.status(400).json({ status: "error", message: "company, fromDate and toDate required" });
  }


  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    await createAuditLog({
      action: "SYNC_START",
      entity: "voucher-sync",
      metadata: { company, fromDate, toDate, voucherType, party }
    });

    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getLedgerVouchersXML(company, fromDate, toDate);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    // Supplier invoice numbers / GSTINs keep their exact text (leading zeros).
    // Default: every voucher is checked and parsed on its own, so a voucher Tally wrote as corrupt XML is reported
    // (and counted as failed) instead of silently hiding every voucher after it. SYNC_LEGACY_PARSE=true restores
    // the original whole-document parse.
    let list;
    let corruptVouchers = [];
    if (process.env.SYNC_LEGACY_PARSE === "true") {
      const parsed = await parseXMLKeepText(responseXML, ["REFERENCE", "PARTYGSTIN"]);
      const collection = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.VOUCHER || [];
      list = Array.isArray(collection) ? collection : [collection];
    } else {
      const split = parseVouchersIsolated(responseXML, ["REFERENCE", "PARTYGSTIN"]);
      list = split.vouchers;
      corruptVouchers = split.corrupt;

      // Tally's corruption is a random glitch, so a voucher that came back corrupt usually comes back clean when
      // Tally is asked for just that day. A few small single-day requests, one at a time with a pause; a failed
      // retry only leaves those vouchers reported as corrupt. SYNC_RETRY_CORRUPT=false turns this off.
      if (corruptVouchers.length && process.env.SYNC_RETRY_CORRUPT !== "false") {
        const retry = await recoverCorruptVouchers({
          vouchers: list,
          corrupt: corruptVouchers,
          textTags: ["REFERENCE", "PARTYGSTIN"],
          fetchDay: (day) => sendToTallyViaConnector(companyId, getLedgerVouchersXML(company, day, day), "sync", userId),
          log: (message) => console.log(`🔁 VOUCHER SYNC: ${message}`)
        });
        if (retry.recovered.length) list = list.concat(retry.recovered);
        console.log(`🔁 VOUCHER SYNC: ${corruptVouchers.length} corrupt -> ${retry.stillCorrupt.length} still corrupt after retrying ${retry.days.length} day(s), ${retry.recovered.length} vouchers recovered`);
        corruptVouchers = retry.stillCorrupt;
      }
    }

    await createAuditLog({
      action: "TALLY_RESPONSE",
      entity: "voucher-sync",
      metadata: { company, totalRecords: list.length + corruptVouchers.length, corruptRecords: corruptVouchers.length }
    });

    let inserted = 0, updated = 0, ignored = 0, failed = 0;

    for (const bad of corruptVouchers) {
      failed++;
      console.log(`⚠️ VOUCHER SYNC: voucher ${bad.number} (${bad.guid}) has corrupt XML from Tally: ${bad.reason}`);
      await createAuditLog({
        action: "VOUCHER_SYNC_RECORD_FAILED",
        entity: "voucher-sync",
        metadata: { company, error: `Corrupt XML from Tally: ${bad.reason}`, voucher: bad.number, guid: bad.guid },
        logType: "ERROR"
      });
    }
    // Every real-Tally-GUID voucher successfully upserted this run — the
    // "Set B" side of the deleted-in-Tally diff below. A fallback-GUID
    // voucher is never added here, so it can never be soft-deleted by this
    // pass (see REAL_TALLY_GUID_PATTERN's comment).
    const syncedRealGuids = [];

    // A voucher whose XML came back corrupt still exists in Tally: count it as present so the soft-delete below
    // never treats a voucher saved earlier as "deleted in Tally".
    for (const bad of corruptVouchers) {
      for (const guid of bad.guids || []) {
        if (REAL_TALLY_GUID_PATTERN.test(guid)) syncedRealGuids.push(guid);
      }
    }

    // Default: vouchers are collected and written in batches of VOUCHER_BATCH_SIZE (one transaction
    // per batch, ~60 ms per round trip made 29,000 one-at-a-time writes take hours).
    // SYNC_LEGACY_ROW_WRITES=true keeps the original one-voucher-per-transaction writes, and a batch
    // that fails falls back to them too, so one bad voucher still fails alone.
    const useLegacyRowWrites = process.env.SYNC_LEGACY_ROW_WRITES === "true";
    // 150 per batch (was 500): a smaller message is less likely to be damaged on an unreliable connection.
    const VOUCHER_BATCH_SIZE = 150;
    const pendingVouchers = [];

    // ORIGINAL per-voucher write, moved here unchanged so it can serve as the legacy path and as the
    // per-voucher fallback for a failed batch.
    const writeVoucherLegacy = async (ctx) => {
      const {
        voucher, originalGuid, voucherNumber, voucherDate, voucherTypeName, partyLedgerName, normalized,
        debitAmount, creditAmount, balance, supplierInvoiceNo, supplierInvoiceDate, partyGstin,
        placeOfSupply, isCancelled, isOptional
      } = ctx;

        const voucherClient = await pool.connect();

        try {
          await voucherClient.query("BEGIN");

          const guid = originalGuid || generateFallbackGuid(
            company, `${voucherDate}_${voucherTypeName}_${voucherNumber}`, "voucher"
          );
          const masterId = voucher?.MASTERID || null;
          const alterId = voucher?.ALTERID || 0;

          const upsertResult = await voucherClient.query(
            `
            INSERT INTO app_test.vouchers (
              guid, master_id, alter_id, company_id, company_name,
              voucher_date, voucher_type, voucher_number, party_ledger_name,
              narration, ledger_entries, debit_amount, credit_amount, balance,
              supplier_invoice_no, supplier_invoice_date, party_gstin, place_of_supply, is_cancelled, is_optional,
              created_at, updated_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,NOW(),NOW())
            ON CONFLICT (company_id, guid) WHERE guid IS NOT NULL AND guid <> ''
            DO UPDATE SET
              master_id = EXCLUDED.master_id,
              alter_id = EXCLUDED.alter_id,
              voucher_date = EXCLUDED.voucher_date,
              voucher_number = EXCLUDED.voucher_number,
              voucher_type = EXCLUDED.voucher_type,
              party_ledger_name = EXCLUDED.party_ledger_name,
              narration = EXCLUDED.narration,
              ledger_entries = EXCLUDED.ledger_entries,
              debit_amount = EXCLUDED.debit_amount,
              credit_amount = EXCLUDED.credit_amount,
              balance = EXCLUDED.balance,
              supplier_invoice_no = EXCLUDED.supplier_invoice_no,
              supplier_invoice_date = EXCLUDED.supplier_invoice_date,
              party_gstin = EXCLUDED.party_gstin,
              place_of_supply = EXCLUDED.place_of_supply,
              is_cancelled = EXCLUDED.is_cancelled,
              is_optional = EXCLUDED.is_optional,
              deleted_at = NULL,
              updated_at = NOW()
            RETURNING (xmax = 0) AS was_inserted
            `,
            [
              guid, masterId, alterId, companyId, company,
              voucherDate, voucherTypeName, voucherNumber, partyLedgerName,
              clean(voucher?.NARRATION), JSON.stringify(normalized),
              debitAmount, creditAmount, balance,
              supplierInvoiceNo, supplierInvoiceDate, partyGstin, placeOfSupply, isCancelled, isOptional
            ]
          );

          if (upsertResult.rows[0]?.was_inserted) inserted++;
          else updated++;

          if (originalGuid && REAL_TALLY_GUID_PATTERN.test(guid)) {
            syncedRealGuids.push(guid);
          }

          for (const entry of normalized) {
            const inventoryAllocations = entry?.["INVENTORYALLOCATIONS.LIST"];
            const allocations = Array.isArray(inventoryAllocations)
              ? inventoryAllocations
              : inventoryAllocations ? [inventoryAllocations] : [];

            if (allocations.length === 0) continue;

            for (const item of allocations) {
              if (!item?.STOCKITEMNAME) continue;

              await voucherClient.query(
                `
                INSERT INTO app_test.sales_items (
                  company_id, company_name, voucher_number, description,
                  actual_quantity, billed_quantity, total_amount,
                  created_at, updated_at
                )
                VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),NOW())
                `,
                [
                  companyId, company, voucherNumber,
                  item?.STOCKITEMNAME || null,
                  parseFloat(String(item?.ACTUALQTY || 0).replace(/[^\d.-]/g, "")),
                  parseFloat(String(item?.BILLEDQTY || 0).replace(/[^\d.-]/g, "")),
                  Math.abs(creditAmount)
                ]
              );
            }
          }

          await voucherClient.query("COMMIT");

        } catch (voucherError) {
          await voucherClient.query("ROLLBACK");
          failed++;
          await createAuditLog({
            action: "VOUCHER_SYNC_RECORD_FAILED",
            entity: "voucher-sync",
            metadata: { company, error: voucherError.message, voucher: voucherNumber },
            logType: "ERROR"
          });
        } finally {
          voucherClient.release();
        }
    };

    // Writes a batch of parsed vouchers with the same upsert and the same sales_items rows as
    // writeVoucherLegacy, but in one transaction and a handful of statements.
    const flushVoucherBatch = async (batch) => {
      if (!batch.length) return;

      const voucherRows = new Map(); // guid -> row; a repeated guid in one batch keeps the LAST one, like sequential upserts
      const itemRows = [];
      let repeatedGuids = 0;

      for (const ctx of batch) {
        const guid = ctx.originalGuid || generateFallbackGuid(
          company, `${ctx.voucherDate}_${ctx.voucherTypeName}_${ctx.voucherNumber}`, "voucher"
        );
        ctx.guid = guid;

        if (voucherRows.has(guid)) repeatedGuids++;
        voucherRows.set(guid, {
          guid,
          master_id: ctx.voucher?.MASTERID || null,
          alter_id: ctx.voucher?.ALTERID || 0,
          company_id: companyId,
          company_name: company,
          voucher_date: ctx.voucherDate,
          voucher_type: ctx.voucherTypeName,
          voucher_number: ctx.voucherNumber,
          party_ledger_name: ctx.partyLedgerName,
          narration: clean(ctx.voucher?.NARRATION),
          ledger_entries: ctx.normalized,
          debit_amount: ctx.debitAmount,
          credit_amount: ctx.creditAmount,
          balance: ctx.balance,
          supplier_invoice_no: ctx.supplierInvoiceNo,
          supplier_invoice_date: ctx.supplierInvoiceDate,
          party_gstin: ctx.partyGstin,
          place_of_supply: ctx.placeOfSupply,
          is_cancelled: ctx.isCancelled,
          is_optional: ctx.isOptional
        });

        // sales_items has no unique key: every voucher's stock lines are inserted, as before.
        for (const entry of ctx.normalized) {
          const inventoryAllocations = entry?.["INVENTORYALLOCATIONS.LIST"];
          const allocations = Array.isArray(inventoryAllocations)
            ? inventoryAllocations
            : inventoryAllocations ? [inventoryAllocations] : [];

          for (const item of allocations) {
            if (!item?.STOCKITEMNAME) continue;
            const actualQty = parseFloat(String(item?.ACTUALQTY || 0).replace(/[^\d.-]/g, ""));
            const billedQty = parseFloat(String(item?.BILLEDQTY || 0).replace(/[^\d.-]/g, ""));
            itemRows.push({
              company_id: companyId,
              company_name: company,
              voucher_number: ctx.voucherNumber,
              description: item?.STOCKITEMNAME || null,
              // NaN stays NaN (JSON would turn it into null); these two columns are text.
              actual_quantity: Number.isNaN(actualQty) ? "NaN" : actualQty,
              billed_quantity: Number.isNaN(billedQty) ? "NaN" : billedQty,
              total_amount: Math.abs(ctx.creditAmount)
            });
          }
        }
      }

      // Two attempts: a database connection that drops or garbles a large message gets one retry on a fresh
      // connection before the batch falls back to one-voucher-at-a-time writes.
      for (let attempt = 1; attempt <= 2; attempt++) {
      const batchClient = await pool.connect();
      let dropClient = false;
      try {
        await batchClient.query("BEGIN");

        const upsert = await batchClient.query(
          `
          INSERT INTO app_test.vouchers (
            guid, master_id, alter_id, company_id, company_name,
            voucher_date, voucher_type, voucher_number, party_ledger_name,
            narration, ledger_entries, debit_amount, credit_amount, balance,
            supplier_invoice_no, supplier_invoice_date, party_gstin, place_of_supply, is_cancelled, is_optional,
            created_at, updated_at
          )
          SELECT
            guid, master_id, alter_id, company_id, company_name,
            voucher_date, voucher_type, voucher_number, party_ledger_name,
            narration, ledger_entries, debit_amount, credit_amount, balance,
            supplier_invoice_no, supplier_invoice_date, party_gstin, place_of_supply, is_cancelled, is_optional,
            NOW(), NOW()
          FROM jsonb_populate_recordset(NULL::app_test.vouchers, $1::jsonb)
          ON CONFLICT (company_id, guid) WHERE guid IS NOT NULL AND guid <> ''
          DO UPDATE SET
            master_id = EXCLUDED.master_id,
            alter_id = EXCLUDED.alter_id,
            voucher_date = EXCLUDED.voucher_date,
            voucher_number = EXCLUDED.voucher_number,
            voucher_type = EXCLUDED.voucher_type,
            party_ledger_name = EXCLUDED.party_ledger_name,
            narration = EXCLUDED.narration,
            ledger_entries = EXCLUDED.ledger_entries,
            debit_amount = EXCLUDED.debit_amount,
            credit_amount = EXCLUDED.credit_amount,
            balance = EXCLUDED.balance,
            supplier_invoice_no = EXCLUDED.supplier_invoice_no,
            supplier_invoice_date = EXCLUDED.supplier_invoice_date,
            party_gstin = EXCLUDED.party_gstin,
            place_of_supply = EXCLUDED.place_of_supply,
            is_cancelled = EXCLUDED.is_cancelled,
            is_optional = EXCLUDED.is_optional,
            deleted_at = NULL,
            updated_at = NOW()
          RETURNING (xmax = 0) AS was_inserted
          `,
          [JSON.stringify([...voucherRows.values()])]
        );

        if (itemRows.length) {
          await batchClient.query(
            `
            INSERT INTO app_test.sales_items (
              company_id, company_name, voucher_number, description,
              actual_quantity, billed_quantity, total_amount,
              created_at, updated_at
            )
            SELECT
              company_id, company_name, voucher_number, description,
              actual_quantity, billed_quantity, total_amount,
              NOW(), NOW()
            FROM jsonb_populate_recordset(NULL::app_test.sales_items, $1::jsonb)
            `,
            [JSON.stringify(itemRows)]
          );
        }

        await batchClient.query("COMMIT");

        const newRows = upsert.rows.filter((r) => r.was_inserted).length;
        inserted += newRows;
        // a guid repeated inside the batch was an insert-then-update (or two updates) one by one
        updated += (upsert.rows.length - newRows) + repeatedGuids;

        for (const ctx of batch) {
          if (ctx.originalGuid && REAL_TALLY_GUID_PATTERN.test(ctx.guid)) syncedRealGuids.push(ctx.guid);
        }
      } catch (batchError) {
        await batchClient.query("ROLLBACK").catch(() => {});
        if (isTransientDbError(batchError)) dropClient = true; // never reuse a connection that may be damaged
        if (attempt === 1 && isTransientDbError(batchError)) {
          console.log(`⚠️ VOUCHER SYNC: batch of ${batch.length} hit a database connection error (${batchError.message}) - retrying once`);
          await sleepMs(2000);
          continue;
        }
        console.log(`⚠️ VOUCHER SYNC: batch of ${batch.length} failed (${batchError.message}) - writing it one voucher at a time`);
        for (const ctx of batch) {
          await writeVoucherLegacy(ctx);
        }
      } finally {
        batchClient.release(dropClient);
      }
      break;
      }
    };

    for (const voucher of list) {
      try {
        const voucherNumber = clean(voucher?.VOUCHERNUMBER);
        const originalGuid = voucher?.GUID || null;
        if (!voucherNumber && !originalGuid) { failed++; continue; }

        const entries = voucher?.["ALLLEDGERENTRIES.LIST"];
        const normalized = Array.isArray(entries) ? entries : entries ? [entries] : [];

        const voucherDate = clean(voucher?.DATE)?.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3");
        const voucherTypeName = clean(voucher?.VOUCHERTYPENAME);
        const partyLedgerName = clean(voucher?.PARTYLEDGERNAME);
        // GST header fields (supplier invoice no/date, party GSTIN, place of
        // supply, cancelled/optional flags) — used by GST filing.
        const supplierInvoiceNo = clean(voucher?.REFERENCE) || null;
        const supplierInvoiceDate = clean(voucher?.REFERENCEDATE)?.match(/^(\d{4})(\d{2})(\d{2})$/)
          ? clean(voucher.REFERENCEDATE).replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3")
          : null;
        const partyGstin = clean(voucher?.PARTYGSTIN)?.toUpperCase() || null;
        const placeOfSupply = clean(voucher?.PLACEOFSUPPLY) || null;
        const yesNo = (v) => (clean(v) == null ? null : /^yes$/i.test(clean(v)));
        const isCancelled = yesNo(voucher?.ISCANCELLED);
        const isOptional = yesNo(voucher?.ISOPTIONAL);

        let debitAmount = 0;
        let creditAmount = 0;

        const partyEntry = normalized.find(entry => clean(entry?.LEDGERNAME) === partyLedgerName);
        if (partyEntry) {
          const amount = Number(partyEntry?.AMOUNT || 0);
          if (amount < 0) debitAmount = Math.abs(amount);
          else creditAmount = amount;
        }

        const balance = debitAmount - creditAmount;

        if (voucherType && !voucherTypeName?.toLowerCase().includes(voucherType.toLowerCase())) {
          ignored++; continue;
        }
        if (party && !partyLedgerName?.toLowerCase().includes(party.toLowerCase())) {
          ignored++; continue;
        }

        const voucherCtx = {
          voucher, originalGuid, voucherNumber, voucherDate, voucherTypeName, partyLedgerName, normalized,
          debitAmount, creditAmount, balance, supplierInvoiceNo, supplierInvoiceDate, partyGstin,
          placeOfSupply, isCancelled, isOptional
        };

        if (useLegacyRowWrites) {
          await writeVoucherLegacy(voucherCtx);
        } else {
          pendingVouchers.push(voucherCtx);
          if (pendingVouchers.length >= VOUCHER_BATCH_SIZE) {
            await flushVoucherBatch(pendingVouchers.splice(0));
          }
        }

      } catch (loopError) {
        failed++;
        await createAuditLog({
          action: "VOUCHER_SYNC_RECORD_FAILED",
          entity: "voucher-sync",
          metadata: { company, error: loopError.message, voucher: voucher?.VOUCHERNUMBER },
          logType: "ERROR"
        });
      }
    }

    // Whatever is left of the last, partly filled batch.
    await flushVoucherBatch(pendingVouchers.splice(0));


    // ===================================================
    //   SOFT-DELETE VOUCHERS NO LONGER IN TALLY
    //
    // Diffs the DB's existing real-GUID vouchers for this exact
    // (company, date range) against syncedRealGuids ("what Tally just
    // sent"). Anything in the DB but missing from that list was deleted
    // in Tally between syncs. Never touches fallback-GUID rows (see
    // REAL_TALLY_GUID_PATTERN), never touches anything outside this
    // sync's own date range, and — critically — never runs at all when
    // Tally's response was empty, so a transient bad/empty response can
    // never be misread as "the user deleted everything".
    // ===================================================
    let softDeleted = 0;
    if (list.length > 0) {
      // withDbRetry: this statement carries a long id list, and one garbled message ("malformed array literal")
      // used to fail the whole piece. It is idempotent, so retrying it is safe.
      const softDeleteResult = await withDbRetry(() => pool.query(
        `
        UPDATE app_test.vouchers
        SET deleted_at = NOW()
        WHERE company_id = $1
          AND voucher_date BETWEEN $2 AND $3
          AND deleted_at IS NULL
          AND guid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]+$'
          AND guid <> ALL($4::text[])
        RETURNING voucher_number
        `,
        [companyId, fromDate.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"), toDate.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"), syncedRealGuids]
      ), { attempts: 3, label: "voucher soft-delete" });
      softDeleted = softDeleteResult.rows.length;

      if (softDeleted > 0) {
        await createAuditLog({
          action: "VOUCHER_SYNC_SOFT_DELETED",
          entity: "voucher-sync",
          metadata: { company, fromDate, toDate, softDeleted, voucherNumbers: softDeleteResult.rows.map((r) => r.voucher_number) }
        });
      }
    }

    const executionTime = Date.now() - startTime;

    await createAuditLog({
      action: "SYNC_COMPLETE",
      entity: "voucher-sync",
      metadata: { company, fromDate, toDate, inserted, updated, ignored, failed, softDeleted, totalRecords: list.length, executionTime }
    });

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Vouchers synced successfully",
      company, fromDate, toDate,
      summary: { inserted, updated, ignored, failed, softDeleted, total: list.length + corruptVouchers.length, xmlCount: list.length + corruptVouchers.length, executionTime },
      data: list.map((voucher) => ({
        guid: voucher?.GUID || null,
        master_id: voucher?.MASTERID || null,
        alter_id: voucher?.ALTERID || null,
        company_name: company,
        date: clean(voucher?.DATE)?.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"),
        voucher_type: clean(voucher?.VOUCHERTYPENAME),
        voucher_number: clean(voucher?.VOUCHERNUMBER),
        party_ledger_name: clean(voucher?.PARTYLEDGERNAME),
        narration: clean(voucher?.NARRATION),
        ledger_entries: (() => {
          const entries = voucher?.["ALLLEDGERENTRIES.LIST"];
          return Array.isArray(entries) ? entries : entries ? [entries] : [];
        })()
      }))
    });
  } catch (err) {
    await createAuditLog({
      action: "SYNC_FAILED",
      entity: "voucher-sync",
      metadata: { company, fromDate, toDate, error: err.message },
      logType: "ERROR"
    });
    console.log("❌ VOUCHER SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* ===================================================
  SALES INVOICE DELIVERY / DISPATCH DETAILS SYNC
  ---------------------------------------------------
  Sales-only. Populates app_test.vouchers.delivery_notes (jsonb) with
  the printed-invoice header block: Reference No. & Date, Other
  References, Mode/Terms of Payment, Buyer's Order No. & Date, Delivery
  Note & Delivery Note Date, Dispatch Doc No., Dispatched Through,
  Destination, Terms of Delivery.

  DEPENDS ON /voucher-sync HAVING ALREADY RUN for the same
  company/fromDate/toDate: this route only UPDATEs rows that
  /voucher-sync already inserted (matched on company_id + voucher_number
  + voucher_date, the same key voucher-sync upserts on), it never
  inserts new voucher rows itself. In the sync worker's step sequence
  this must run AFTER voucher-sync — same ordering dependency as
  stock-group-gst-sync running before stock-group-summary-sync.

  Sales-only filtering happens Tally-side via $$IsSales:$VoucherTypeName
  in the XML's SalesInvoiceDeliveryOnly formula (getSalesInvoiceDetailsXML),
  so custom sales voucher types (e.g. "Sales GST") are included too. The
  UPDATE matches on the exact voucher_type Tally returned, the same value
  voucher-sync stored.
=================================================== */
router.get("/sales-invoice-details-sync", async (req, res) => {
  const company = req.query.company;
  const fromDate = req.query.fromDate;
  const toDate = req.query.toDate;

  if (!company || !fromDate || !toDate) {
    return res.status(400).json({
      status: "error",
      message: "company, fromDate and toDate required",
    });
  }

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    // ---------------------------------------------------------
    // USER
    // ---------------------------------------------------------

    const userId = await requireUser(req, res);

    if (!userId) {
      return;
    }



    // ---------------------------------------------------------
    // COMPANY
    // ---------------------------------------------------------

    const companyId = await getCompanyId(
      userId,
      company,
      pool,
      req.query.companyId
    );

    if (!companyId) {
      throw new Error("Company not found");
    }

    const owns = await userOwnsCompany(
      userId,
      companyId,
      pool
    );

    if (!owns) {

      return res.status(403).json({
        status: "error",
        message: "This company is not paired with your account.",
      });
    }

    // ---------------------------------------------------------
    // BUILD TALLY XML
    // ---------------------------------------------------------

    const xml = getSalesInvoiceDetailsXML(
      company,
      fromDate,
      toDate
    );

    console.log(
      "📤 SALES INVOICE DETAILS XML REQUEST:"
    );

    console.log(xml);

    // ---------------------------------------------------------
    // SEND TO TALLY THROUGH CONNECTOR
    // ---------------------------------------------------------

    const responseXML = await sendToTallyViaConnector(
      companyId,
      xml,
      "sync",
      userId
    );

    // ---------------------------------------------------------
    // PARSE XML
    // ---------------------------------------------------------

    const parsed = await parseXML(responseXML);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    // ---------------------------------------------------------
    // GET VOUCHERS
    // ---------------------------------------------------------

    const collection =
      parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.VOUCHER || [];

    const list = Array.isArray(collection)
      ? collection
      : [collection];

    console.log(
      `📦 Sales vouchers received from Tally: ${list.length}`
    );

    // ---------------------------------------------------------
    // COUNTERS
    // ---------------------------------------------------------

    let updated = 0;
    let notFound = 0;
    let skipped = 0;

    // ---------------------------------------------------------
    // PROCESS EACH SALES VOUCHER
    // ---------------------------------------------------------

       // Small helper: Tally sub-lists can come back as a single object or
    // an array depending on how many entries exist — always normalize.
    const firstOf = (v) => (Array.isArray(v) ? v[0] : v || null);

   for (const voucher of list) {
  const voucherNumber = clean(voucher?.VOUCHERNUMBER);
  const voucherDate = clean(voucher?.DATE)?.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3");
  const voucherTypeName = clean(voucher?.VOUCHERTYPENAME);

  // Sales-only filtering is done Tally-side ($$IsSales in the XML), which
  // also covers custom sales voucher types like "Sales GST" — a literal
  // "sales" name check here would wrongly skip those.
  if (!voucherNumber || !voucherDate || !voucherTypeName) {
    skipped++;
    continue;
  }

  // NATIVEMETHOD returns flat scalar fields directly on the voucher —
  // no INVOICEDELNOTES.LIST / INVOICEORDERLIST.LIST nesting to unwrap.
 // Shared with the single-voucher "send to Tally and print" fetch
  // (voucherUpsert.service.js) so both write the same delivery_notes shape.
  // BASICDUEDATEOFPYMT, not BASICPAYMENTTERMS/PAYMENTMODE, holds the printed
  // "Mode/Terms of Payment" value (confirmed against live Tally output).
 const deliveryNotes = buildDeliveryNotes(voucher);
  const result = await client.query(
    `
    UPDATE app_test.vouchers
    SET
      delivery_notes = $1::jsonb,
      updated_at = NOW()
    WHERE company_id = $2
      AND voucher_number = $3
      AND voucher_date = $4
      AND voucher_type = $5
    `,
    [JSON.stringify(deliveryNotes), companyId, voucherNumber, voucherDate, voucherTypeName]
  );

  if (result.rowCount > 0) {
    updated++;
  } else {
    notFound++;
    console.log(`⚠️ Voucher not found in DB: ${voucherNumber} / ${voucherDate}`);
  }
}
    // ---------------------------------------------------------
    // COMMIT
    // ---------------------------------------------------------

    await client.query("COMMIT");

    // ---------------------------------------------------------
    // RESPONSE
    // ---------------------------------------------------------

    return res.status(200).json({
      status: "success",
      source: "tally",

      message:
        "Sales invoice delivery details synced successfully",

      company,
      fromDate,
      toDate,

      summary: {
        total: list.length,
        updated,
        notFound,
        skipped,
      },
    });

  } catch (err) {

    // ---------------------------------------------------------
    // ROLLBACK
    // ---------------------------------------------------------

    try {
      if (client) await client.query("ROLLBACK").catch(() => {});
    } catch (rollbackError) {
      console.error(
        "❌ ROLLBACK ERROR:",
        rollbackError.message
      );
    }

    console.log(
      "❌ SALES INVOICE DELIVERY DETAILS SYNC ERROR:",
      err.message
    );

    console.error(err);

    return res.status(500).json({
      status: "error",
      message: err.message,
    });

  } finally {

    if (client) client.release();

  }
});
/* ===================================================
  PARENT GROUPS SYNC
=================================================== */
// Saves Tally's group list (a getParentGroupsXML response) into parent_groups.
// Used by the ALL LEDGERS step (which already has the response) and by /parent-groups.
async function saveParentGroups(client, companyId, company, responseXML) {
  const parsed = await parseXML(responseXML);
  const collection = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.GROUP || [];
  const list = Array.isArray(collection) ? collection : collection ? [collection] : [];

  let inserted = 0, updated = 0, ignored = 0;

  for (const group of list) {
    const groupName = clean(
      group?.NAME ||
      (Array.isArray(group?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME)
        ? group?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME?.[0]
        : group?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME)
    );
    if (!groupName) continue;

    const originalGuid = group?.GUID || group?.$?.GUID || null;
    const guid = originalGuid || generateFallbackGuid(company, groupName, "parentgroup");
    const masterId = group?.MASTERID || group?.$?.MASTERID || null;
    const alterId = group?.ALTERID || group?.$?.ALTERID || null;

    const result = await upsertRecord(
      "app_test.parent_groups", guid, masterId, alterId,
      [companyId, company, groupName],
      ["company_id", "company_name", "group_name"],
      client
    );

    if (result.action === "inserted") inserted++;
    else if (result.action === "updated") updated++;
    else ignored++;
  }

  return { inserted, updated, ignored, total: list.length };
}

router.get("/parent-groups", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    // Reuse the identical group list ALL LEDGERS fetched earlier in this sync, if it's
    // fresh; otherwise ask Tally. SYNC_GROUPS_REFETCH=true always asks Tally.
    const cachedXML = process.env.SYNC_GROUPS_REFETCH === "true" ? null : takeGroupResponse(companyId);
    const responseXML = cachedXML ?? await sendToTallyViaConnector(companyId, getParentGroupsXML(company), "sync", userId);
    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    const { inserted, updated, ignored, total } = await saveParentGroups(client, companyId, company, responseXML);

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: cachedXML ? "tally (reused from all-ledgers)" : "tally",
      message: "Parent groups synced successfully",
      company,
      summary: { inserted, updated, ignored, total }
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ PARENT GROUPS ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

    /* ===================================================
      GROUP BALANCES SYNC (UPDATED WITH company_id)
    =================================================== */

/* ===================================================
   GROUP BALANCES SYNC (UPDATED WITH company_id)
=================================================== */
router.get("/payable-debtors", async (req, res) => {
  const company = req.query.company;
  if (!company) {
    return res.status(400).json({ status: "error", message: "company query parameter required" });
  }

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    // One Tally request for all five groups (was 5-6 requests in a row). Matching rules
    // and stored labels are unchanged — see groupBalances.service.js.
    // SYNC_GROUPS_LEGACY=true goes back to the old per-group requests below.
    const useLegacyGroups = process.env.SYNC_GROUPS_LEGACY === "true";
    let combined = null;
    if (!useLegacyGroups) {
      const responseXML = await sendToTallyViaConnector(companyId, getDashboardGroupBalancesXML(company), "sync", userId);
      combined = pickGroupBalances(parseDashboardGroups(responseXML));
      for (const g of Object.values(combined)) {
        // Same fallback GUID the old per-group code used, so a group without a GUID keeps its row.
        if (g.hasData && !g.guid) g.guid = generateFallbackGuid(company, g.group_name, 'groupbalance');
      }
    }

    // ── Legacy path: used by Debtors / Creditors / Stock-in-Hand ──
    // These exports come back with a TALLYMESSAGE wrapper.
    const getGroupData = async (groupName) => {
      const xml = getGroupBalanceXML(company, groupName);
      const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
      const parsed = await parseXML(responseXML);
      const group = parsed?.ENVELOPE?.BODY?.DATA?.TALLYMESSAGE?.GROUP;

      const originalGuid = group?.GUID || null;
      const guid = originalGuid || generateFallbackGuid(company, groupName, 'groupbalance');

      return {
        // Tally returned nothing for this group at all (transient
        // connector/timeout miss, no retry today) — distinct from "Tally
        // returned a real zero balance". upsertGroup below skips the
        // write entirely when this is false, instead of writing a
        // synthetic-GUID zero-balance row that would shadow the real one.
        hasData: Boolean(group),
        guid,
        masterId: group?.MASTERID || null,
        alterId: group?.ALTERID || null,
        group_name: clean(group?.$?.NAME || group?.["@NAME"] || groupName),
        parent_group: clean(group?.PARENT),
        opening_balance: parseAmount(group?.OPENINGBALANCE),
        closing_balance: parseAmount(group?.CLOSINGBALANCE)
      };
    };

    // ── New path: used by Sales / Purchase (Collection-type export, ──
    // no TALLYMESSAGE wrapper — path is DATA > COLLECTION > GROUP).
    // Filters on ReservedName in the XML itself to avoid matching
    // stray user-created duplicate groups (e.g. "Sales Account" vs
    // the real reserved "Sales Accounts").
    const getCollectionGroupData = async (xml, fallbackLabel) => {
      const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
      const parsed = await parseXML(responseXML);

      let group = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.GROUP;

      // Defensive: if Tally ever returns more than one match, prefer
      // the reserved/built-in group, then any with an actual balance.
      if (Array.isArray(group)) {
        const reservedNameOf = (g) => g?.["@_RESERVEDNAME"] ?? g?.$?.RESERVEDNAME ?? g?.["@RESERVEDNAME"];
        group =
          group.find(g => reservedNameOf(g) === fallbackLabel) ||
          group.find(g => parseAmount(g?.CLOSINGBALANCE) !== 0) ||
          group[0];
      }

      const originalGuid = group?.GUID || null;
      const guid = originalGuid || generateFallbackGuid(company, fallbackLabel, 'groupbalance');

      return {
        // See getGroupData's identical hasData comment above.
        hasData: Boolean(group),
        guid,
        masterId: group?.MASTERID || null,
        alterId: group?.ALTERID || null,
        group_name: clean(group?.["@_NAME"] ?? group?.$?.NAME ?? group?.["@NAME"] ?? fallbackLabel),
        parent_group: clean(group?.PARENT),
        opening_balance: parseAmount(group?.OPENINGBALANCE),
        closing_balance: parseAmount(group?.CLOSINGBALANCE)
      };
    };

    let debtors, creditors, stock, sales, purchase;
    if (combined) {
      ({ debtors, creditors, stock, sales, purchase } = combined);
    } else {
      debtors   = await getGroupData("Sundry Debtors");
      creditors = await getGroupData("Sundry Creditors");

      // ── Stock-in-Hand — Tally sometimes stores this group under a ──
      // different spelling ("Stock-in-Hand" vs "Stock in Hand"). Retry
      // the alt spelling if the first comes back empty.
      stock = await getGroupData("Stock-in-Hand");
      if (!stock.group_name || (!stock.opening_balance && !stock.closing_balance && !stock.guid)) {
        stock = await getGroupData("Stock in Hand");
      }

      // ── Sales & Purchase ─────────────────────────────────────────
      sales    = await getCollectionGroupData(getSalesGroupXML(company), "Sales Accounts");
      purchase = await getCollectionGroupData(getPurchaseGroupXML(company), "Purchase Accounts");
    }

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    let inserted = 0, updated = 0, ignored = 0, skipped = 0;

    const upsertGroup = async (g) => {
      // Tally's connector call for this group came back empty (transient
      // miss) — writing a synthetic-fallback-GUID zero-balance row here
      // would create a duplicate that the read side's "most recently
      // updated" query picks over the real row, silently zeroing out the
      // dashboard's Sales/Purchase/etc. figure until some future sync
      // happens to round-trip that group successfully again. Skip the
      // write entirely instead — leave the real row exactly as it was.
      if (!g.hasData) {
        skipped++;
        return;
      }

      const result = await upsertRecord(
        "app_test.group_balances", g.guid, g.masterId, g.alterId,
        [companyId, company, g.group_name, g.parent_group, g.opening_balance, g.closing_balance],
        ["company_id", "company_name", "group_name", "parent_group", "opening_balance", "closing_balance"],
        client,
        // Balance snapshot, not master data — see upsertRecord's
        // forceOverwrite comment. Without this, every sync after the
        // first silently froze Sales/Purchase/Stock/Debtors/Creditors.
        { forceOverwrite: true }
      );
      if (result.action === "inserted") inserted++;
      else if (result.action === "updated") updated++;
      else ignored++;
    };

    await upsertGroup(debtors);
    await upsertGroup(creditors);
    await upsertGroup(stock);
    await upsertGroup(sales);
    await upsertGroup(purchase);

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Group balances synced successfully",
      company,
      summary: { inserted, updated, ignored, skipped, total: 5 },
      data: { debtors, creditors, stock, sales, purchase }
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ GROUP BALANCES ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

    /* ===================================================
      ALL PARENT GROUPS DETAILS SYNC (UPDATED WITH company_id)
    =================================================== */

    router.get("/all-parent-groups", async (req, res) => {
      const userId = await requireUser(req, res);
      if (!userId) return;

      const company = req.query.company;
      const groupName = req.query.groupName;
      
      if (!company || !groupName) {
        return res.status(400).json({
          status: "error",
          message: "company and groupName required"
        });
      }
      
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        
        // Get company_id using helper — scoped to this user's own companies.
        // (Was called as getCompanyId(company, client), shifting every
        // argument by one, so it always failed; and it had no ownership check.)
        const companyId = await getCompanyId(userId, company, client);
        if (!companyId || !(await userOwnsCompany(userId, companyId, client))) {
          await client.query("ROLLBACK");
          return res.status(404).json({ status: "error", message: "Company not found" });
        }

        const xml = getAllParentGroupDetailsXML(company, groupName);
        // The resolved user, not a client-supplied x-user-id header.
        const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
        const parsed = await parseXML(responseXML);
        
        const collection = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.LEDGER || [];
        const list = Array.isArray(collection) ? collection : [collection];
        
        let inserted = 0, updated = 0, ignored = 0;
        
        for (const ledger of list) {
          const ledgerName = clean(ledger?.$?.NAME || ledger?.["@NAME"] || ledger?.NAME || ledger?.MAILINGNAME);
          if (!ledgerName) continue;
          
          const originalGuid = ledger?.GUID || ledger?.$?.GUID || null;
          const guid = originalGuid || generateFallbackGuid(company, `${groupName}_${ledgerName}`, 'allparentgroup');
          const masterId = ledger?.MASTERID || ledger?.$?.MASTERID || null;
          const alterId = ledger?.ALTERID || ledger?.$?.ALTERID || null;
          const openingBalance = cleanBalance(ledger?.OPENINGBALANCE);
          const closingBalance = cleanBalance(ledger?.CLOSINGBALANCE);
          
          const result = await upsertRecord(
            "app_test.all_parent_groups", guid, masterId, alterId,
            [
              companyId,
              company,
              ledgerName,
              groupName,
              Array.isArray(ledger?.["ADDRESS.LIST"]?.ADDRESS)
                ? ledger["ADDRESS.LIST"].ADDRESS.map(a => clean(a)).filter(Boolean).join(", ")
                : clean(ledger?.["ADDRESS.LIST"]?.ADDRESS),
              clean(ledger?.STATENAME || ledger?.STATE || ledger?.LEDSTATENAME),
              clean(ledger?.COUNTRYNAME || ledger?.LEDCOUNTRYNAME),
              clean(ledger?.PINCODE),
              clean(ledger?.INCOMETAXNUMBER),
              clean(ledger?.PARTYGSTIN),
              clean(ledger?.GSTREGISTRATIONTYPE),
              clean(ledger?.CONTACTPERSON),
              clean(ledger?.PHONE || ledger?.LEDGERPHONE),
              clean(ledger?.MOBILE || ledger?.LEDGERMOBILE),
              clean(ledger?.FAX),
              clean(ledger?.EMAIL || ledger?.LEDGEREMAIL),
              openingBalance,
              closingBalance,
              // Was `< 0 ? "Cr" : "Dr"` — the reverse of every other sync.
              balanceTypeOf(openingBalance),
              balanceTypeOf(closingBalance)
            ],
            [
              "company_id", "company_name", "ledger_name", "parent_group", "address", "state", "country",
              "pincode", "pan_number", "gst_number", "gst_registration_type", "contact_name",
              "phone_number", "primary_phone_number", "fax_no", "email", "opening_balance",
              "closing_balance", "opening_balance_type", "closing_balance_type"
            ],
            client
          );

          // Same stale-balance problem as all_ledger_details: a skipped
          // upsert ("alter_id_not_newer") must still take the new balances.
          if (result.action === "ignored") {
            await client.query(
              `UPDATE app_test.all_parent_groups
                  SET opening_balance = $1, closing_balance = $2,
                      opening_balance_type = $3, closing_balance_type = $4,
                      updated_at = NOW()
                WHERE company_id = $5 AND ledger_name = $6 AND parent_group = $7`,
              [openingBalance, closingBalance, balanceTypeOf(openingBalance),
               balanceTypeOf(closingBalance), companyId, ledgerName, groupName]
            );
          }



          if (result.action === "inserted") inserted++;
          else if (result.action === "updated") updated++;
          else ignored++;
        }
        
        await client.query("COMMIT");
        
        return res.status(200).json({
          status: "success",
          source: "tally",
          message: "All parent groups details synced successfully",
          company,
          parent_group: groupName,
          summary: { inserted, updated, ignored, total: list.length }
        });
      } catch (err) {
        await client.query("ROLLBACK");
        console.log("❌ ALL PARENT GROUPS ERROR:", err.message);
        return res.status(500).json({
          status: "error",
          message: err.message
        });
      } finally {
        client.release();
      }
    });

/* ===================================================
  PROFIT LOSS SYNC
=================================================== */
router.get("/profit-loss-sync", async (req, res) => {
  const company = req.query.company;
  const fromDate = req.query.fromDate;
  const toDate = req.query.toDate;

  if (!company || !fromDate || !toDate) {
    return res.status(400).json({ status: "error", message: "company, fromDate and toDate required" });
  }

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getProfitLossXML(company, fromDate, toDate);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    const groups = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.GROUP || [];
    const list = Array.isArray(groups) ? groups : [groups];

    // Pure calculation lives in services/profitLossCalc.js (unit-tested).
    const {
      totalSales, totalPurchase, directExpenses, directIncomes, stockValue, openingStock,
      indirectIncome, indirectExpenses, grossProfit, netProfit, profitMargin
    } = computeProfitLoss(list);
    console.log(`P&L SYNC groups returned: ${list.length}; closingStock=${stockValue} openingStock=${openingStock}`);

    const profitLossData = {
      totalSales, totalPurchase, directExpenses, directIncomes, stockValue, openingStock,
      indirectIncome, indirectExpenses, grossProfit, netProfit, profitMargin
    };

    const guid = `${companyId}_${fromDate}_${toDate}`;
    const alterId = 1;

    const result = await upsertRecord(
      "app_test.profit_loss", guid, null, alterId,
      [companyId, company, fromDate, toDate, totalSales, totalPurchase, stockValue, grossProfit, netProfit, profitMargin],
      ["company_id", "company_name", "from_date", "to_date", "total_sales", "total_purchase", "stock_value", "gross_profit", "net_profit", "profit_margin"],
      client,
      // A period's totals are a snapshot with a fixed alterId, so without this a re-sync never replaced them.
      { forceOverwrite: true }
    );

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Profit loss synced successfully",
      company, fromDate, toDate,
      dateRange: { from: formatDate(fromDate), to: formatDate(toDate) },
      summary: { action: result.action },
      data: profitLossData
    });

  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("❌ PROFIT LOSS SYNC ERROR:", err.message);
    return res.status(500).json({
      status: "error",
      message: err.message,
      detail: process.env.NODE_ENV === "development" ? err.stack : undefined
    });
  } finally {
    if (client) client.release();
  }
});

function formatDate(dateStr) {
  if (dateStr.length === 8) {
    const year = dateStr.substring(0, 4);
    const month = dateStr.substring(4, 6);
    const day = dateStr.substring(6, 8);
    return `${day}-${month}-${year}`;
  }
  return dateStr;
}

/* ===================================================
  STOCK GROUP SUMMARY SYNC
=================================================== */
router.get("/stock-group-summary-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getStockGroupSummaryXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = parseXMLKeepText(responseXML, STOCK_ITEM_TEXT_TAGS);

    // Company-level default GST rate, for items/groups whose GST source is
    // "As per Company/Stock Group" (their own stored rate is 0). Best effort:
    // a failure just leaves those items at 0 as before.
    let companyGst = { igst: 0, cgst: 0, sgst: 0 };
    try {
      const cgXml = await sendToTallyViaConnector(companyId, getCompanyDefaultGstRateXML(company), "sync", userId);
      const cg = (await parseXML(cgXml))?.ENVELOPE?.BODY?.DATA?.COLLECTION?.COMPANY;
      const c0 = Array.isArray(cg) ? cg[0] : cg;
      companyGst = {
        igst: parseFloat(c0?.IGSTRATE) || 0,
        cgst: parseFloat(c0?.CGSTRATE) || 0,
        sgst: parseFloat(c0?.SGSTRATE) || 0,
      };
    } catch (e) {
      console.log("COMPANY DEFAULT GST FETCH FAILED:", e.message);
    }

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    const stockItems = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.STOCKITEM || [];
    const list = Array.isArray(stockItems) ? stockItems : [stockItems];

    // Stock-GROUP-level GST, used as a fallback for items with no GST
    // override of their own (populated by the stock-group-gst-sync step,
    // which the sync worker runs immediately before this one). Keyed by
    // lower(trim(group_name)) -> latest row for that group.
    const groupGstResult = await client.query(
      `
      SELECT DISTINCT ON (lower(trim(group_name)))
        group_name, hsn_code, igst_rate, cgst_rate, sgst_rate, gst_applicable
      FROM app_test.stock_group_gst_details
      WHERE company_id = $1
      ORDER BY lower(trim(group_name)), id DESC
      `,
      [companyId]
    );
    const groupGstMap = new Map(
      groupGstResult.rows.map((row) => [String(row.group_name || "").trim().toLowerCase(), row])
    );

    // GST rate/HSN now come back as flat fields (IGSTRATE, CGSTRATE, SGSTRATE,
    // HSNCODE) computed directly by Tally via TDL formulas in
    // getStockGroupSummaryXML — validated live against a running Tally
    // instance. The old code walked GSTDETAILS.LIST -> STATEWISEDETAILS.LIST
    // manually and read a field path (RATEOFTAX) that never actually existed
    // in Tally's real XML, which is why rates were always 0.
    function extractItemFields(item) {
      let itemName =
        item?.NAME || item?.["@_NAME"] || item?.["$"]?.NAME ||
        item?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME || null;

      if (Array.isArray(itemName)) itemName = itemName[0];
      if (typeof itemName === "object" && itemName !== null) {
        itemName = itemName._ || itemName.NAME || JSON.stringify(itemName);
      }
      itemName = clean(itemName);

      const groupName = (item?.PARENT || "").replace("&#4;", "").trim();
      const unit = clean(item?.BASEUNITS || null);
      const quantity = parseFloat(item?.CLOSINGBALANCE || 0) || 0;
      const rawStockValue = parseFloat(item?.CLOSINGVALUE || 0) || 0;
      const stockValue = rawStockValue * -1;

      let hsnCode = clean(item?.HSNCODE || null) || null;
      let igstRate = parseFloat(item?.IGSTRATE) || 0;
      let cgstRate = parseFloat(item?.CGSTRATE) || 0;
      let sgstRate = parseFloat(item?.SGSTRATE) || 0;

      // Tally's own "GST Applicable: Applicable / Not Applicable" flag on
      // the item itself. Absent/blank is treated as applicable (keeps
      // existing behavior for items synced before this flag was fetched);
      // only an explicit "Not Applicable" flips this false.
      const itemGstApplicable =
        String(item?.GSTAPPLICABLE || "").trim().toLowerCase() !== "not applicable";

      // Item has no GST override of its own -> fall back to its stock
      // group's rate (set once at the company/group level in Tally) —
      // but ONLY if the item hasn't explicitly opted out of GST itself.
      // Previously this only checked "rates are zero", which can't tell
      // an item with no override apart from one deliberately marked
      // Not Applicable — the latter would silently inherit a taxed
      // group's rate and get charged GST it was explicitly exempted from.
      if (!igstRate && !cgstRate && !sgstRate && itemGstApplicable) {
        const groupGst = groupGstMap.get(groupName.toLowerCase());
        if (groupGst && groupGst.gst_applicable !== false) {
          igstRate = parseFloat(groupGst.igst_rate) || 0;
          cgstRate = parseFloat(groupGst.cgst_rate) || 0;
          sgstRate = parseFloat(groupGst.sgst_rate) || 0;
          if (!hsnCode) hsnCode = groupGst.hsn_code || null;
        }
      }

      // Still nothing, and the item's GST source in Tally is "As per
      // Company/Stock Group": the effective rate is the company's own.
      if (
        !igstRate && !cgstRate && !sgstRate && itemGstApplicable &&
        /as per company/i.test(String(item?.GSTSRC || ""))
      ) {
        igstRate = companyGst.igst;
        cgstRate = companyGst.cgst;
        sgstRate = companyGst.sgst;
      }

      // Belt-and-braces: an item explicitly Not Applicable is never taxed,
      // even if it somehow still carries a stale nonzero rate of its own.
      if (!itemGstApplicable) {
        igstRate = 0; cgstRate = 0; sgstRate = 0;
      }

      const aliasName = clean(item?.ALIAS || null) || null;
      // PartNumber is the native field; $PartNoText is the fallback.
      const partNumber =
        clean(item?.PARTNUMBER || null) || clean(item?.PARTNOOUT || null) || null;
      const mailingName = clean(item?.MAILINGOUT || null) || null;
      const batches = extractBatches(item);

      const gstRate = igstRate;
      const gstApplicable = itemGstApplicable;

      return { itemName, groupName, unit, quantity, stockValue, hsnCode, gstRate, cgstRate, sgstRate, igstRate, gstApplicable, aliasName, partNumber, mailingName, batches };
    }

    let inserted = 0, updated = 0;
    const syncedItemNames = new Set();

    for (const item of list) {
      const { itemName, groupName, unit, quantity, stockValue, hsnCode, gstRate, cgstRate, sgstRate, igstRate, gstApplicable, aliasName, partNumber, mailingName, batches } = extractItemFields(item);
      const batchesJson = JSON.stringify(batches);
      if (itemName) syncedItemNames.add(itemName.toLowerCase());

      // Keyed on company_id: same-named companies (one per user pairing)
      // must not share rows. Legacy rows with no company_id are matched by
      // name once and adopted by the UPDATE below.
      const existing = await client.query(
        `SELECT id FROM app_test.stock_group_summary
         WHERE item_name = $2
           AND (company_id = $1 OR (company_id IS NULL AND company_name = $3))
         ORDER BY (company_id IS NULL), id
         LIMIT 1`,
        [companyId, itemName, company]
      );

      if (existing.rows.length > 0) {
        await client.query(
          `
          UPDATE app_test.stock_group_summary
          SET company_id=$1, company_name=$2, group_name=$3, hsn_code=$4, quantity=$5, stock_value=$6,
              unit=$7, gst_rate=$8, cgst_rate=$9, sgst_rate=$10, igst_rate=$11, gst_applicable=$12,
              alias_name=$13, part_number=$14, mailing_name=$16, batches=$17::jsonb, updated_at=NOW()
          WHERE id=$15
          `,
          [companyId, company, groupName, hsnCode, quantity, stockValue, unit, gstRate, cgstRate, sgstRate, igstRate, gstApplicable, aliasName, partNumber, existing.rows[0].id, mailingName, batchesJson]
        );
        updated++;
        continue;
      }

      await client.query(
        `
        INSERT INTO app_test.stock_group_summary
        (company_id, company_name, group_name, item_name, hsn_code, quantity, stock_value, unit, gst_rate, cgst_rate, sgst_rate, igst_rate, gst_applicable, alias_name, part_number, mailing_name, batches)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)
        `,
        [companyId, company, groupName, itemName, hsnCode, quantity, stockValue, unit, gstRate, cgstRate, sgstRate, igstRate, gstApplicable, aliasName, partNumber, mailingName, batchesJson]
      );
      inserted++;
    }

    const { softDeleted, restored } = await syncMasterSoftDelete(
      client, "app_test.stock_group_summary", "item_name", companyId, syncedItemNames
    );

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Stock group summary synced successfully",
      company,
      summary: { inserted, updated, soft_deleted: softDeleted, restored, total: list.length },
      data: list.map((item) => {
        const { itemName, groupName, unit, quantity, stockValue, hsnCode, gstRate, cgstRate, sgstRate, igstRate, gstApplicable, aliasName, partNumber, mailingName, batches } = extractItemFields(item);
        return { group_name: groupName, item_name: itemName, hsn_code: hsnCode, quantity, stock_value: stockValue, unit, gst_rate: gstRate, cgst_rate: cgstRate, sgst_rate: sgstRate, igst_rate: igstRate, gst_applicable: gstApplicable, alias_name: aliasName, part_number: partNumber, mailing_name: mailingName, batches };
      })
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ STOCK GROUP SUMMARY SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  STOCK GROUP GST SYNC
  Group-level GST fallback data — must run BEFORE
  /stock-group-summary-sync in the worker's sync sequence, since that
  route reads this table to resolve items with no GST override of their own.
=================================================== */
router.get("/stock-group-gst-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getStockGroupGSTXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    const stockGroups = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.STOCKGROUP || [];
    const list = Array.isArray(stockGroups) ? stockGroups : [stockGroups];

    let inserted = 0, updated = 0;

    for (const group of list) {
      let groupName =
        group?.NAME || group?.["@_NAME"] ||
        group?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME || null;
      if (Array.isArray(groupName)) groupName = groupName[0];
      if (typeof groupName === "object" && groupName !== null) {
        groupName = groupName._ || groupName.NAME || JSON.stringify(groupName);
      }
      groupName = clean(groupName);
      if (!groupName) continue;

      const hsnCode = clean(group?.HSNCODE || null) || null;
      let igstRate = parseFloat(group?.IGSTRATE) || 0;
      let cgstRate = parseFloat(group?.CGSTRATE) || 0;
      let sgstRate = parseFloat(group?.SGSTRATE) || 0;
      let cessRate = parseFloat(group?.CESSRATE) || 0;

      // Tally's own "GST Applicable: Applicable / Not Applicable" flag —
      // absent/blank means the field wasn't set either way, which we treat
      // as applicable (preserves pre-existing behavior for groups synced
      // before this flag was fetched). Only an explicit "Not Applicable"
      // flips this false.
      const gstApplicable =
        String(group?.GSTAPPLICABLE || "").trim().toLowerCase() !== "not applicable";

      // A group explicitly marked GST-not-applicable should never hand a
      // nonzero rate down to items that fall back to it.
      if (!gstApplicable) {
        igstRate = 0; cgstRate = 0; sgstRate = 0; cessRate = 0;
      }

      const existing = await client.query(
        `SELECT id FROM app_test.stock_group_gst_details WHERE company_id = $1 AND lower(trim(group_name)) = lower(trim($2))`,
        [companyId, groupName]
      );

      if (existing.rows.length > 0) {
        await client.query(
          `
          UPDATE app_test.stock_group_gst_details
          SET company_name=$1, hsn_code=$2, igst_rate=$3, cgst_rate=$4, sgst_rate=$5, cess_rate=$6, gst_applicable=$7, updated_at=NOW()
          WHERE id = $8
          `,
          [company, hsnCode, igstRate, cgstRate, sgstRate, cessRate, gstApplicable, existing.rows[0].id]
        );
        updated++;
        continue;
      }

      await client.query(
        `
        INSERT INTO app_test.stock_group_gst_details
        (company_id, company_name, group_name, hsn_code, igst_rate, cgst_rate, sgst_rate, cess_rate, gst_applicable)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        `,
        [companyId, company, groupName, hsnCode, igstRate, cgstRate, sgstRate, cessRate, gstApplicable]
      );
      inserted++;
    }

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Stock group GST details synced successfully",
      company,
      summary: { inserted, updated, total: list.length }
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ STOCK GROUP GST SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  CREATE SYNC JOB — /manual
=================================================== */
router.post("/manual", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const { company, fromYear, toYear, fromDate, toDate, companyId: requestedCompanyId } = req.body;

    // Real dates (fromDate/toDate, YYYY-MM-DD) are what a connector sends now; fromYear/toYear still work
    // for older connectors. The range is pulled one financial year at a time.
    const pieces = company ? resolveSyncRange({ fromDate, toDate, fromYear, toYear }) : [];
    if (!company || !pieces.length) {
      return res.status(400).json({
        status: "error",
        message: fromDate || toDate
          ? "Company, a valid fromDate and a toDate on or after it are required"
          : "Company, fromDate and toDate (or fromYear and toYear) are required"
      });
    }
    const rangeFrom = pieces[0].fromDate;
    const rangeTo = pieces[pieces.length - 1].toDate;

    const trimmedCompany = company.trim();

    const existingCompany = await pool.query(
      `
      SELECT c.id
      FROM app_test.companies c
      JOIN app_test.connector_pairing_tokens cpt
        ON cpt.company_id = c.id
      WHERE cpt.user_id = $1
        AND cpt.is_used = TRUE
        AND c.name = $2
        AND ($3::int IS NULL OR c.id = $3::int)
      ORDER BY c.id DESC
      LIMIT 1
      `,
      [userId, trimmedCompany, requestedCompanyId || null]
    );

    if (!existingCompany.rows.length) {
      return res.status(404).json({
        status: "error",
        message: "Company not found. Sync companies from your paired Tally first."
      });
    }

    const companyId = existingCompany.rows[0].id;
    const owns = await userOwnsCompany(userId, companyId);
    if (!owns) {
      return res.status(403).json({
        status: "error",
        message: "This company is not paired with your account."
      });
    }

    const cooldown = await checkSyncCooldown(companyId);
    if (cooldown.throttled) {
      return res.status(429).json({
        status: "error",
        message: `Please wait ${cooldown.retryAfterSeconds}s before syncing this company again`,
        retryAfterSeconds: cooldown.retryAfterSeconds
      });
    }

    if (await rejectIfConnectorOffline(res, companyId, userId)) return;

    await pool.query(
      `
      UPDATE app_test.companies
      SET financial_year_start = $2,
          financial_year_end = $3,
          updated_at = NOW()
      WHERE id = $1
      `,
      [companyId, pieces[0].startYear, pieces[pieces.length - 1].startYear + 1]
    );

    const payload = {
      company: trimmedCompany,
      companyId,
      fromYear: pieces[0].startYear,
      toYear: pieces[pieces.length - 1].startYear + 1,
      fromDate: rangeFrom,
      toDate: rangeTo
    };

    const result = await pool.query(
      `
      INSERT INTO app_test.job_logs (job_type, status, payload, user_id)
      VALUES ($1, $2, $3, $4)
      RETURNING id
      `,
      ["manual_sync", "pending", payload, userId]
    );

    const jobLogId = result.rows[0].id;

    // companyId travels with the job: the worker needs it for the licence check (and to pin every step to this exact company).
    await safeEnqueueSync(jobLogId, { jobLogId, company: trimmedCompany, companyId, ...payload, userId });

    return res.status(200).json({
      status: "success",
      message: "Sync job created successfully",
      data: { jobId: jobLogId, company: trimmedCompany, status: "pending" }
    });

  } catch (err) {
    console.log(err.message);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* ===================================================
  DASHBOARD SYNC (AUTO)
  Syncs the company currently opened/selected in dashboard.

  IMPORTANT:
  The dashboard must send:
    {
      "companyId": 12
    }

  We DO NOT select the latest paired company.
  We use the exact companyId selected in the dashboard
  and verify that it belongs to the logged-in user.
=================================================== */
router.post("/manual-auto", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const { companyId } = req.body;

    // -------------------------------------------------
    // VALIDATE COMPANY ID
    // -------------------------------------------------
    const numericCompanyId = Number(companyId);

    if (!companyId || !Number.isInteger(numericCompanyId)) {
      return res.status(400).json({
        status: "error",
        message: "Valid companyId is required"
      });
    }

    // -------------------------------------------------
    // GET THE EXACT SELECTED COMPANY
    // AND VERIFY USER OWNS/IS PAIRED WITH IT
    // -------------------------------------------------
    const companyResult = await pool.query(
      `
      SELECT
        c.id,
        c.name,
        c.financial_year_start,
        c.financial_year_end
      FROM app_test.companies c
      JOIN app_test.connector_pairing_tokens cpt
        ON cpt.company_id = c.id
      WHERE c.id = $1
        AND cpt.user_id = $2
        AND cpt.is_used = TRUE
        AND c.financial_year_start IS NOT NULL
        AND c.financial_year_end IS NOT NULL
      ORDER BY cpt.created_at DESC
      LIMIT 1
      `,
      [numericCompanyId, userId]
    );

    if (!companyResult.rows.length) {
      return res.status(403).json({
        status: "error",
        message: "This company is not synced or not paired with your account."
      });
    }

    // -------------------------------------------------
    // EXACT COMPANY SELECTED FROM DASHBOARD
    // -------------------------------------------------
    const {
      id: syncCompanyId,
      name: company_name,
      financial_year_start: from_year,
      financial_year_end: to_year
    } = companyResult.rows[0];

    const cooldown = await checkSyncCooldown(syncCompanyId);
    if (cooldown.throttled) {
      return res.status(429).json({
        status: "error",
        message: `Please wait ${cooldown.retryAfterSeconds}s before syncing this company again`,
        retryAfterSeconds: cooldown.retryAfterSeconds
      });
    }

    if (await rejectIfConnectorOffline(res, syncCompanyId, userId)) return;

    console.log("===============================================");
    console.log("🔄 DASHBOARD AUTO SYNC");
    console.log("===============================================");
    console.log("User ID       :", userId);
    console.log("Company ID    :", syncCompanyId);
    console.log("Company       :", company_name);
    console.log("From Year     :", from_year);
    console.log("To Year       :", to_year);
    console.log("===============================================");

    // -------------------------------------------------
    // CREATE JOB PAYLOAD
    // -------------------------------------------------
    // Re-sync exactly the financial years this company was synced for before (kept per company), not
    // just two years; falls back to the stored start/end year when none are recorded yet.
    const knownYears = await pool.query(
      `
      SELECT to_char(MIN(from_date), 'YYYY-MM-DD') AS from_date, to_char(MAX(to_date), 'YYYY-MM-DD') AS to_date
      FROM app_test.company_financial_years
      WHERE company_id = $1
      `,
      [syncCompanyId]
    ).then((r) => r.rows[0]).catch(() => null);

    const payload = {
      company: company_name,
      companyId: syncCompanyId,
      fromYear: from_year,
      toYear: to_year,
      ...(knownYears?.from_date && knownYears?.to_date
        ? { fromDate: knownYears.from_date, toDate: knownYears.to_date }
        : {})
    };

    // -------------------------------------------------
    // CREATE JOB LOG
    // -------------------------------------------------
    const result = await pool.query(
      `
      INSERT INTO app_test.job_logs
        (job_type, status, payload, user_id)
      VALUES
        ($1, $2, $3, $4)
      RETURNING id
      `,
      [
        "manual_sync",
        "pending",
        payload,
        userId
      ]
    );

    const jobLogId = result.rows[0].id;

    // -------------------------------------------------
    // ADD SYNC JOB TO BULLMQ
    // -------------------------------------------------
    await safeEnqueueSync(jobLogId, {
      jobLogId,
      ...payload,
      userId
    });

    // -------------------------------------------------
    // RESPONSE
    // -------------------------------------------------
    return res.status(200).json({
      status: "success",
      message: "Dashboard sync started successfully.",
      data: {
        jobId: jobLogId,
        companyId: syncCompanyId,
        company: company_name,
        fromYear: from_year,
        toYear: to_year,
        status: "pending"
      }
    });

  } catch (err) {
    console.error(
      "❌ DASHBOARD AUTO SYNC ERROR:",
      err.message
    );

    return res.status(500).json({
      status: "error",
      message: err.message
    });
  }
});
/* ===================================================
  UNITS SYNC
=================================================== */
router.get("/units-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getUnitsXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    const units = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.UNIT || [];
    const list = Array.isArray(units) ? units : [units];

    let inserted = 0, updated = 0, ignored = 0;

    for (const unit of list) {
      const unitName = clean(unit?.NAME);
      if (!unitName) continue;

      const guid = generateFallbackGuid(company, unitName, "unit");

      const result = await upsertRecord(
        "app_test.units", guid, null, 1,
        [companyId, company, unitName],
        ["company_id", "company_name", "unit_name"],
        client
      );

      if (result.action === "inserted") inserted++;
      else if (result.action === "updated") updated++;
      else ignored++;
    }

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Units synced successfully",
      company,
      summary: { inserted, updated, ignored, total: list.length }
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ UNITS SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  LEDGER PRIMARY GROUP HELPERS
  Tally only gives a ledger its immediate PARENT group. A ledger under a
  user-created sub-group ("ABC" under Sundry Creditors) must still land on
  the Creditors tab, so we walk the group hierarchy upward and stop at the
  first group the Ledger page classifies by — or, failing that, at the
  top-level (Primary) group.
=================================================== */
const CLASSIFYING_GROUPS = ["Sundry Debtors", "Sundry Creditors", "Bank Accounts", "Bank OD A/c"];

// Tally prefixes reserved names with a &#4; control char in some exports.
const cleanGroupName = (value) => {
  const cleaned = clean(value);
  if (!cleaned) return null;
  return cleaned.replace(/&#4;/g, "").replace(/[\x00-\x1F]/g, "").trim() || null;
};

// Map of lower-cased group name -> { name, parent } for the whole company.
async function fetchGroupHierarchy(companyId, company, userId) {
  const responseXML = await sendToTallyViaConnector(companyId, getParentGroupsXML(company), "sync", userId);
  // Kept so ALL LEDGERS can save the group list (parent_groups) without asking Tally again.
  rememberGroupResponse(companyId, responseXML);
  const parsed = await parseXML(responseXML);
  const collection = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.GROUP || [];
  const list = Array.isArray(collection) ? collection : collection ? [collection] : [];

  const hierarchy = new Map();
  for (const group of list) {
    const rawName = group?.NAME || group?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME;
    const name = cleanGroupName(Array.isArray(rawName) ? rawName[0] : rawName);
    if (!name) continue;
    hierarchy.set(name.toLowerCase(), { name, parent: cleanGroupName(group?.PARENT) });
  }
  return hierarchy;
}

function resolvePrimaryGroup(parentGroup, hierarchy) {
  let current = cleanGroupName(parentGroup);
  if (!current) return null;

  // Depth cap guards against a malformed (cyclic) hierarchy.
  for (let depth = 0; depth < 50; depth++) {
    const classifying = CLASSIFYING_GROUPS.find((g) => g.toLowerCase() === current.toLowerCase());
    if (classifying) return classifying;

    const node = hierarchy.get(current.toLowerCase());
    if (!node) return current;
    if (!node.parent || node.parent.toLowerCase() === "primary") return node.name;
    current = node.parent;
  }
  return current;
}

/* ===================================================
  ALL LEDGERS SYNC
=================================================== */
router.get("/all-ledgers-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getAllLedgersXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    const collection = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.LEDGER || [];
    const list = Array.isArray(collection) ? collection : [collection];

    // A failed group fetch must not fail the ledger sync — primary_group is
    // then left untouched and the UI falls back to parent_group.
    let groupHierarchy = null;
    try {
      groupHierarchy = await fetchGroupHierarchy(companyId, company, userId);
    } catch (groupErr) {
      // A failed group fetch is tolerated, but "the connector is not taking any work" is not a
      // group problem: let it through so the sync stops instead of waiting again on every step.
      if (String(groupErr.message).includes(CONNECTOR_NOT_PICKING_UP_CODE)) throw groupErr;
      console.log("⚠️ ALL LEDGERS SYNC: group hierarchy fetch failed, primary_group not refreshed:", groupErr.message);
    }

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    let inserted = 0, updated = 0, ignored = 0, primaryGroupUpdated = 0, billwiseLedgers = 0;
    const insertedLedgers = [];
    const updatedLedgers = [];
    const syncedLedgerNames = new Set();
    const syncedLedgerGuids = new Set();

    // Default: the loop below only parses each ledger and bulkSyncLedgers() applies the same rules
    // against one snapshot of the company's rows, writing in batches. SYNC_LEGACY_ROW_WRITES=true
    // runs the original row-by-row writes instead (identical results, many more round trips).
    const useLegacyRowWrites = process.env.SYNC_LEGACY_ROW_WRITES === "true";
    const ledgerRecords = [];

    for (const ledger of list) {
      let rawLedgerName =
        ledger?.$?.NAME || ledger?.["@NAME"] || ledger?.NAME || ledger?.MAILINGNAME ||
        ledger?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME;

      if (Array.isArray(rawLedgerName)) rawLedgerName = rawLedgerName[0];

      const ledgerName = clean(rawLedgerName);
      if (!ledgerName) { ignored++; continue; }
      syncedLedgerNames.add(ledgerName.toLowerCase());

      const originalGuid = ledger?.GUID || ledger?.$?.GUID || null;
      const guid = originalGuid || generateFallbackGuid(company, ledgerName, "ledger");
      if (originalGuid && REAL_TALLY_GUID_PATTERN.test(guid)) syncedLedgerGuids.add(guid.toLowerCase());
      const masterId = ledger?.MASTERID || ledger?.$?.MASTERID || null;
      const alterId = ledger?.ALTERID || ledger?.$?.ALTERID || null;
      const isBillwise = isBillwiseOn(ledger?.ISBILLWISEON);
      if (isBillwise) billwiseLedgers++;

      const openingBalance = cleanBalance(ledger?.OPENINGBALANCE);
      const closingBalance = cleanBalance(ledger?.CLOSINGBALANCE);
      const openingBalanceType = balanceTypeOf(openingBalance);
      const closingBalanceType = balanceTypeOf(closingBalance);

      const address = Array.isArray(ledger?.["ADDRESS.LIST"]?.ADDRESS)
        ? ledger["ADDRESS.LIST"].ADDRESS.map(a => clean(a)).filter(Boolean).join(", ")
        : clean(ledger?.["ADDRESS.LIST"]?.ADDRESS);

      const phone = clean(ledger?.PHONE || ledger?.LEDGERPHONE);
      const mobile = clean(ledger?.MOBILE || ledger?.LEDGERMOBILE);
      const email = clean(ledger?.EMAIL || ledger?.LEDGEREMAIL);
      const fax = clean(ledger?.FAX);
      const contactPerson = clean(
        ledger?.CONTACTPERSON ||
        ledger?.["CONTACTDETAILS.LIST"]?.CONTACTPERSON ||
        ledger?.["CONTACTDETAILS.LIST"]?.NAME ||
        (Array.isArray(ledger?.["CONTACTDETAILS.LIST"])
          ? (ledger["CONTACTDETAILS.LIST"][0]?.CONTACTPERSON || ledger["CONTACTDETAILS.LIST"][0]?.NAME)
          : null)
      );

      const gstList = ledger?.["LEDGSTREGDETAILS.LIST"];
      const gstNumber = clean(Array.isArray(gstList) ? gstList[0]?.GSTIN : gstList?.GSTIN);
      const panNumber = clean(ledger?.INCOMETAXNUMBER);
      const gstRegistrationType = clean(ledger?.GSTREGISTRATIONTYPE);
      const state = clean(ledger?.STATENAME || ledger?.STATE || ledger?.LEDSTATENAME);
      const country = clean(ledger?.COUNTRYNAME || ledger?.LEDCOUNTRYNAME);
      const pincode = clean(ledger?.PINCODE);
      const parentGroup = clean(ledger?.PARENT || ledger?.GROUPNAME);

      const data = [
        companyId, company, ledgerName, parentGroup, address, state, country, pincode,
        panNumber, gstNumber, gstRegistrationType, contactPerson, phone, mobile, fax, email,
        openingBalance, closingBalance, openingBalanceType, closingBalanceType, isBillwise
      ];

      const columns = [
        "company_id", "company_name", "ledger_name", "parent_group", "address", "state", "country", "pincode",
        "pan_number", "gst_number", "gst_registration_type", "contact_name", "phone_number",
        "primary_phone_number", "fax_no", "email", "opening_balance", "closing_balance",
        "opening_balance_type", "closing_balance_type", "is_billwise"
      ];

      if (!useLegacyRowWrites) {
        ledgerRecords.push({
          ledgerName, originalGuid, guid, masterId, alterId, parentGroup,
          openingBalance, closingBalance, openingBalanceType, closingBalanceType,
          data: Object.fromEntries(columns.map((column, i) => [column, data[i]]))
        });
        continue;
      }

      // A ledger created through the app is written to this table right after
      // the Tally push (masterUpsert.service.js) with a placeholder GUID. Give
      // that row the real GUID/master id first so the upsert below updates it
      // in place instead of inserting a second copy.
      if (originalGuid && REAL_TALLY_GUID_PATTERN.test(guid)) {
        await adoptPushedLedgerRow(client, companyId, ledgerName, guid, masterId);
      }

      const result = await upsertRecord("app_test.all_ledger_details", guid, masterId, alterId, data, columns, client);

      // Balances are a point-in-time snapshot (see upsertRecord's
      // forceOverwrite note): a new voucher changes a ledger's closing
      // balance — and possibly its Dr/Cr side — without touching the
      // ledger master's alter_id, so the upsert above skips the row as
      // "alter_id_not_newer". Always write the latest balances here; the
      // master fields keep their alter_id gating.
      if (result.action === "ignored") {
        await client.query(
          `UPDATE app_test.all_ledger_details
              SET opening_balance = $1, closing_balance = $2,
                  opening_balance_type = $3, closing_balance_type = $4,
                  updated_at = NOW()
            WHERE company_id = $5 AND ledger_name = $6
              AND (opening_balance IS DISTINCT FROM $1::numeric
                OR closing_balance IS DISTINCT FROM $2::numeric
                OR opening_balance_type IS DISTINCT FROM $3
                OR closing_balance_type IS DISTINCT FROM $4)`,
          [openingBalance, closingBalance, openingBalanceType, closingBalanceType, companyId, ledgerName]
        );
        // Same for ISBILLWISEON: rows synced before is_billwise existed keep their alter_id.
        await client.query(
          `UPDATE app_test.all_ledger_details
              SET is_billwise = $1, updated_at = NOW()
            WHERE company_id = $2 AND ledger_name = $3 AND is_billwise IS DISTINCT FROM $1`,
          [isBillwise, companyId, ledgerName]
        );
      }


      // Written outside upsertRecord on purpose: moving group ABC to a new
      // parent changes the GROUP's alter_id, not the ledger's, so the upsert
      // would skip this row as "alter_id_not_newer" and keep a stale value.
      if (groupHierarchy) {
        const primaryGroup = resolvePrimaryGroup(parentGroup, groupHierarchy);
        if (primaryGroup) {
          const pgResult = await client.query(
            `UPDATE app_test.all_ledger_details
                SET primary_group = $1
              WHERE company_id = $2 AND ledger_name = $3
                AND primary_group IS DISTINCT FROM $1`,
            [primaryGroup, companyId, ledgerName]
          );
          if (pgResult.rowCount > 0) primaryGroupUpdated++;
        }
      }

      if (result.action === "inserted") {
        inserted++;
        insertedLedgers.push({ name: ledgerName, guid, parent_group: parentGroup, gst_number: gstNumber, has_address: !!address, has_phone: !!(phone || mobile) });
      } else if (result.action === "updated") {
        updated++;
        updatedLedgers.push({ name: ledgerName, guid, parent_group: parentGroup });
      } else {
        ignored++;
      }
    }

    if (!useLegacyRowWrites) {
      const bulk = await bulkSyncLedgers(client, companyId, ledgerRecords, groupHierarchy, {
        REAL_TALLY_GUID_PATTERN, tallyCompanyGuidPrefix, resolvePrimaryGroup
      });
      inserted += bulk.counts.inserted;
      updated += bulk.counts.updated;
      ignored += bulk.counts.ignored;
      primaryGroupUpdated += bulk.counts.primaryGroupUpdated;
      insertedLedgers.push(...bulk.insertedLedgers);
      updatedLedgers.push(...bulk.updatedLedgers);
    }

    const { softDeleted, restored } = await syncMasterSoftDelete(
      client, "app_test.all_ledger_details", "ledger_name", companyId, syncedLedgerNames, syncedLedgerGuids
    );

    await client.query("COMMIT");
    client.release();
    client = null; // released before the bills request, so no connection is held while Tally works

    // Outstanding bills are an extra: a failure is reported as a warning and
    // does not fail the ledger sync.
    const warnings = [];
    let bills = null;
    try {
      bills = await syncPartyBills(companyId, company, userId);
    } catch (billsErr) {
      console.log("⚠️ ALL LEDGERS SYNC: party bills sync failed:", billsErr.message);
      warnings.push(`Outstanding bills were not synced: ${billsErr.message}`);
    }

    // Former PARENT GROUPS and PURCHASE/SALES LEDGERS steps, now part of this one. Like the
    // bills, each is an extra: a failure is a warning and does not fail the ledger sync.
    const inOwnTransaction = async (work) => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const out = await work(c);
        await c.query("COMMIT");
        return out;
      } catch (e) {
        await c.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    };

    let parentGroups = null;
    try {
      // The group list fetched above for primary groups; asks Tally only if that fetch failed.
      const groupsXML = takeGroupResponse(companyId)
        ?? await sendToTallyViaConnector(companyId, getParentGroupsXML(company), "sync", userId);
      parentGroups = await inOwnTransaction((c) => saveParentGroups(c, companyId, company, groupsXML));
    } catch (pgErr) {
      if (String(pgErr.message).includes(CONNECTOR_NOT_PICKING_UP_CODE)) throw pgErr;
      console.log("⚠️ ALL LEDGERS SYNC: parent groups sync failed:", pgErr.message);
      warnings.push(`Parent groups were not synced: ${pgErr.message}`);
    }

    let purchaseSales = null;
    try {
      // Read from the ledgers committed just above: no Tally request.
      purchaseSales = await inOwnTransaction((c) => syncPurchaseSalesFromLedgers(c, companyId));
      if (purchaseSales?.removed > 0) {
        console.log(`🧹 PURCHASE/SALES LEDGERS: removed ${purchaseSales.removed} ledger(s) no longer in Tally:`, purchaseSales.removedNames);
      }
    } catch (psErr) {
      console.log("⚠️ ALL LEDGERS SYNC: purchase/sales ledgers sync failed:", psErr.message);
      warnings.push(`Purchase/Sales ledgers were not synced: ${psErr.message}`);
    }

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "All ledger details synced successfully",
      company,
      summary: {
        total_found: list.length, inserted, updated, ignored, soft_deleted: softDeleted, restored,
        primary_group_updated: primaryGroupUpdated, group_hierarchy_loaded: !!groupHierarchy,
        billwise_ledgers: billwiseLedgers,
        bills_synced: bills ? bills.count : null,
        parent_groups: parentGroups,
        purchase_sales_ledgers: purchaseSales
          ? { inserted: purchaseSales.inserted, updated: purchaseSales.updated, removed: purchaseSales.removed, total: purchaseSales.total }
          : null
      },
      ...(warnings.length ? { warnings } : {}),
      samples: { inserted: insertedLedgers.slice(0, 5), updated: updatedLedgers.slice(0, 5) },
      data_summary: {
        with_gst: insertedLedgers.filter(l => l.gst_number).length + updatedLedgers.filter(l => l.gst_number).length,
        with_address: insertedLedgers.filter(l => l.has_address).length + updatedLedgers.filter(l => l.has_address).length,
        with_phone: insertedLedgers.filter(l => l.has_phone).length + updatedLedgers.filter(l => l.has_phone).length
      }
    });

  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ ALL LEDGERS SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  PURCHASE AND SALES LEDGER SYNC
=================================================== */
router.get("/purchase-sales-ledgers-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    // No Tally request: the ALL LEDGERS step earlier in this sync already stored every
    // ledger with its parent group. Falls back to asking Tally only if that table has
    // nothing for this company. SYNC_PS_LEDGERS_LEGACY=true always asks Tally.
    if (process.env.SYNC_PS_LEDGERS_LEGACY !== "true") {
      client = await pool.connect();
      await client.query("BEGIN");
      const fromDb = await syncPurchaseSalesFromLedgers(client, companyId);
      if (fromDb) {
        await client.query("COMMIT");
        if (fromDb.removed > 0) {
          console.log(`🧹 PURCHASE/SALES LEDGERS: removed ${fromDb.removed} ledger(s) no longer in Tally:`, fromDb.removedNames);
        }
        const { removedNames, ...summary } = fromDb;
        return res.status(200).json({
          status: "success",
          source: "all_ledger_details",
          message: "Purchase/Sales ledgers synced successfully",
          company,
          summary,
        });
      }
      await client.query("ROLLBACK");
      client.release();
      client = null;
    }

    const xml = getPurchaseSalesLedgersXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    const ledgers = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.LEDGER || [];
    const list = Array.isArray(ledgers) ? ledgers : [ledgers];

    let inserted = 0, updated = 0, ignored = 0;

    for (const ledger of list) {
      let rawName =
        ledger?.$?.NAME || ledger?.["@NAME"] || ledger?.NAME ||
        ledger?.["LANGUAGENAME.LIST"]?.["NAME.LIST"]?.NAME || null;

      if (Array.isArray(rawName)) rawName = rawName[0];
      if (typeof rawName === "object" && rawName !== null) rawName = rawName?._ || null;

      const ledgerName = clean(rawName);
      if (!ledgerName) { ignored++; continue; }

      const parentGroup = clean(ledger?.PARENT || ledger?.$?.PARENT || "")?.replace(/&#4;/g, "").trim() || null;
      const normalizedParent = (parentGroup || "").toLowerCase().trim();

      let ledgerType = null;
      if (normalizedParent.includes("purchase")) ledgerType = "PURCHASE";
      else if (normalizedParent.includes("sales")) ledgerType = "SALES";
      else { ignored++; continue; }

      const existing = await client.query(
        `SELECT id FROM app_test.company_purchase_sales_ledgers WHERE company_id = $1 AND ledger_name = $2`,
        [companyId, ledgerName]
      );

      if (existing.rows.length) {
        await client.query(
          `UPDATE app_test.company_purchase_sales_ledgers SET parent_group=$1, ledger_type=$2, updated_at=NOW() WHERE id=$3`,
          [parentGroup, ledgerType, existing.rows[0].id]
        );
        updated++;
      } else {
        await client.query(
          `
          INSERT INTO app_test.company_purchase_sales_ledgers
          (company_id, ledger_name, parent_group, ledger_type, created_at, updated_at)
          VALUES ($1, $2, $3, $4, NOW(), NOW())
          `,
          [companyId, ledgerName, parentGroup, ledgerType]
        );
        inserted++;
      }
    }

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Purchase/Sales ledgers synced successfully",
      company,
      summary: { inserted, updated, ignored, total: list.length }
    });

  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ PURCHASE/SALES LEDGER SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  GODOWN SYNC
=================================================== */
router.get("/godown-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getGodownsXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    // getGodownsXML is a Collection export (DATA > COLLECTION > GODOWN); the
    // old "Godown Summary" report shape (ENVELOPE > DSPACCNAME) is kept as a
    // fallback.
    const rawGodowns =
      parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.GODOWN ||
      parsed?.ENVELOPE?.DSPACCNAME ||
      [];
    const list = Array.isArray(rawGodowns) ? rawGodowns : [rawGodowns];

    let inserted = 0, updated = 0, ignored = 0;

    for (const godown of list) {
      // The parser drops XML attributes (<GODOWN NAME="...">), so a Collection
      // export's name is only reachable via LANGUAGENAME.LIST > NAME.LIST > NAME.
      const langNames = godown?.["LANGUAGENAME.LIST"];
      const langList = Array.isArray(langNames) ? langNames[0] : langNames;
      let godownName =
        godown?.DSPDISPNAME ||
        godown?.$?.NAME ||
        godown?.["@NAME"] ||
        godown?.NAME ||
        langList?.["NAME.LIST"]?.NAME ||
        (typeof godown === "string" ? godown : null);
      if (Array.isArray(godownName)) godownName = godownName[0];
      if (godownName && typeof godownName === "object") godownName = godownName._ || null;
      godownName = clean(godownName);
      if (!godownName) { ignored++; continue; }

      const existing = await client.query(
        `SELECT id FROM app_test.godown_details WHERE company_id = $1 AND LOWER(TRIM(godown_name)) = LOWER(TRIM($2)) LIMIT 1`,
        [companyId, godownName]
      );

      if (existing.rows.length) {
        await client.query(`UPDATE app_test.godown_details SET updated_at = NOW() WHERE id = $1`, [existing.rows[0].id]);
        updated++;
      } else {
        await client.query(
          `INSERT INTO app_test.godown_details (company_id, company_name, godown_name, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())`,
          [companyId, company, godownName]
        );
        inserted++;
      }
    }

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Godowns synced successfully",
      company,
      summary: { inserted, updated, ignored, total: list.length }
    });

  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ GODOWN SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  GODOWN STOCK SYNC
  Closing qty/value of each item in each godown. Runs after GODOWNS, asking
  Tally once per synced godown; the company's rows are replaced in one
  transaction so a stale item never lingers in a godown.
=================================================== */
// One row per (godown, item): a name repeated in Tally's output (or differing
// only by case) is summed so the unique key never trips.
const mergeGodownRows = (rows) => {
  const byKey = new Map();
  for (const r of rows) {
    const key = `${r.godownName.toLowerCase()}|${r.itemName.toLowerCase()}`;
    const prev = byKey.get(key);
    if (prev) {
      prev.qty += r.qty;
      prev.value += r.value;
      prev.rate = prev.qty ? prev.value / prev.qty : prev.rate;
    } else {
      byKey.set(key, {
        godown_name: r.godownName, item_name: r.itemName, unit: r.unit, qty: r.qty, rate: r.rate, value: r.value,
        is_group: Boolean(r.isGroup), stock_group: r.stockGroup || null,
      });
    }
  }
  return [...byKey.values()];
};

router.get("/godown-stock-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const godowns = (await pool.query(
      `SELECT godown_name FROM app_test.godown_details WHERE company_id = $1 ORDER BY godown_name`,
      [companyId]
    )).rows.map((r) => r.godown_name);

    // A company with a single godown holds all its stock there, so the item
    // master (synced just before, by STOCK GROUP SUMMARY) already has every
    // figure: no Tally request is needed. Otherwise one request: Tally's
    // Godown Summary report. Its rows come in order as <DSPACCNAME> (name) +
    // <DSPSTKINFO> (qty/rate/value) pairs: a godown row, then that godown's
    // stock groups and ungrouped items.
    const singleGodown = godowns.length === 1;
    const responseXML = singleGodown
      ? ""
      : await sendToTallyViaConnector(companyId, getGodownStockXML(company), "sync", userId);
    const decode = (s) => String(s ?? "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")
      .trim();
    const tag = (block, name) => decode(block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]);
    const pairRe = /<DSPACCNAME>([\s\S]*?)<\/DSPACCNAME>\s*<DSPSTKINFO>([\s\S]*?)<\/DSPSTKINFO>/g;

    // The report is flat (godown, group, its items, next group...), so tell
    // lines apart by name: stock groups and each item's group come from the
    // synced item master; an item not in the master falls under the last group.
    const master = (await pool.query(
      `SELECT DISTINCT ON (LOWER(TRIM(item_name))) item_name, group_name, unit,
              quantity::float AS quantity, stock_value::float AS stock_value
         FROM app_test.stock_group_summary
        WHERE company_id = $1 AND deleted_at IS NULL
        ORDER BY LOWER(TRIM(item_name)), id DESC`,
      [companyId]
    )).rows;
    // Names are matched ignoring case and repeated spaces (the master and the
    // report don't always space a name the same way).
    const nameKey = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();
    const itemGroup = new Map(master.map((r) => [nameKey(r.item_name), r.group_name || null]));
    const groupNames = new Set(master.map((r) => nameKey(r.group_name)).filter(Boolean));

    const godownKeys = new Map(godowns.map((g) => [nameKey(g), g]));
    const rows = [];
    let currentGodown = null;
    let currentGroup = null;
    // Exploding every level also lists each item's batches right under it
    // (same columns, adding up to the item). Track what the last item still
    // has unaccounted for so its batch lines are skipped, not counted twice.
    let batchLeft = null;
    for (const [, nameBlock, infoBlock] of String(responseXML || "").matchAll(pairRe)) {
      const name = tag(nameBlock, "DSPDISPNAME");
      if (!name) continue;
      const key = nameKey(name);
      // "90 oth" -> 90 + "oth"; blank for value-only lines such as Labour.
      const qtyText = tag(infoBlock, "DSPCLQTY");
      const qty = parseFloat(qtyText.replace(/,/g, "")) || 0;
      const rawValue = parseFloat(tag(infoBlock, "DSPCLAMTA").replace(/,/g, "")) || 0;

      const godown = godownKeys.get(key);
      if (godown) { currentGodown = godown; currentGroup = null; batchLeft = null; continue; }
      if (!currentGodown) continue;
      const isGroup = groupNames.has(key) && !itemGroup.has(key);
      const isKnownItem = itemGroup.has(key);
      if (!isGroup && !isKnownItem && batchLeft &&
          (Math.abs(batchLeft.qty) > 0.0001 || Math.abs(batchLeft.value) > 0.005)) {
        batchLeft.qty -= qty;
        batchLeft.value -= rawValue;
        continue;
      }
      batchLeft = isGroup ? null : { qty, value: rawValue };
      if (isGroup) currentGroup = name;
      const stockGroup = isGroup ? null
        : isKnownItem ? itemGroup.get(key)
        : currentGroup;
      if (qty === 0 && rawValue === 0) continue;
      rows.push({
        godownName: currentGodown,
        itemName: name,
        isGroup,
        stockGroup,
        unit: qtyText.replace(/^[-\d.,\s]+/, "").trim() || null,
        qty,
        rate: parseFloat(tag(infoBlock, "DSPCLRATE").replace(/,/g, "")) || 0,
        // Tally exports stock value with the opposite sign; flip it so it
        // reads like the Tally screen ((-) for negative stock).
        value: -rawValue,
      });
    }

    if (singleGodown) {
      // Same shape the report gives: each stock group with its total value,
      // then its items; items outside any group ("Primary") stand on their own.
      // The master already uses the Tally-screen sign, so no flip here.
      const only = godowns[0];
      const isTopLevel = (g) => !g || nameKey(g) === "primary";
      const groupTotals = new Map();
      const items = [];
      for (const r of master) {
        const qty = Number(r.quantity) || 0;
        const value = Number(r.stock_value) || 0;
        if (qty === 0 && value === 0) continue;
        const group = isTopLevel(r.group_name) ? null : r.group_name;
        items.push({
          godownName: only, itemName: r.item_name, isGroup: false, stockGroup: group,
          unit: r.unit || null, qty, rate: qty ? Math.abs(value / qty) : 0, value,
        });
        if (group) groupTotals.set(group, (groupTotals.get(group) || 0) + value);
      }
      const byName = (a, b) => a.localeCompare(b, "en", { sensitivity: "base" });
      for (const g of [...groupTotals.keys()].sort(byName)) {
        rows.push({ godownName: only, itemName: g, isGroup: true, stockGroup: null, unit: null, qty: 0, rate: 0, value: groupTotals.get(g) });
      }
      rows.push(...items.sort((a, b) => byName(a.itemName, b.itemName)));
    }
    const failed = [];

    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      failed.length
        ? `DELETE FROM app_test.stock_godown_balance WHERE company_id = $1 AND NOT (godown_name = ANY($2::text[]))`
        : `DELETE FROM app_test.stock_godown_balance WHERE company_id = $1`,
      failed.length ? [companyId, failed] : [companyId]
    );
    if (rows.length) {
      await client.query(
        `INSERT INTO app_test.stock_godown_balance
           (company_id, company_name, godown_name, item_name, unit, closing_qty, closing_rate, closing_value, is_group, stock_group, synced_at)
         SELECT $1, $2, r.godown_name, r.item_name, r.unit, r.qty, r.rate, r.value, r.is_group, r.stock_group, NOW()
         FROM jsonb_to_recordset($3::jsonb) AS r(godown_name text, item_name text, unit text, qty numeric, rate numeric, value numeric, is_group boolean, stock_group text)`,
        [companyId, company, JSON.stringify(mergeGodownRows(rows))]
      );
    }
    await client.query("COMMIT");

    // Cross-check: all godowns together must hold the same stock value as the
    // item master (company-wide closing value). Top-level lines only (group
    // totals + ungrouped items), so items inside a group aren't added twice.
    // A gap means the report was read wrongly (e.g. a batch taken as an item);
    // it is logged and returned, never blocks the sync.
    const groupKeys = new Set(rows.filter((r) => r.isGroup).map((r) => `${nameKey(r.godownName)}|${nameKey(r.itemName)}`));
    const godownTotal = rows
      .filter((r) => r.isGroup || !r.stockGroup || !groupKeys.has(`${nameKey(r.godownName)}|${nameKey(r.stockGroup)}`))
      .reduce((s, r) => s + r.value, 0);
    const masterTotal = Number((await pool.query(
      `SELECT COALESCE(SUM(stock_value), 0) AS total FROM (
         SELECT DISTINCT ON (LOWER(TRIM(item_name))) stock_value
           FROM app_test.stock_group_summary
          WHERE company_id = $1 AND deleted_at IS NULL
          ORDER BY LOWER(TRIM(item_name)), id DESC) t`,
      [companyId]
    )).rows[0].total);
    const difference = Math.round((godownTotal - masterTotal) * 100) / 100;
    const totalsMatch = Math.abs(difference) < 0.05;
    if (!totalsMatch) {
      console.log(`⚠️ GODOWN STOCK (${company}): godown total ${godownTotal.toFixed(2)} vs item master ${masterTotal.toFixed(2)} (difference ${difference.toFixed(2)})`);
    }

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: failed.length ? `Godown stock synced; ${failed.length} godown(s) failed` : "Godown stock synced successfully",
      company,
      summary: {
        godowns: godowns.length, failed, rows: rows.length,
        totals_check: {
          godown_total: Math.round(godownTotal * 100) / 100,
          item_master_total: Math.round(masterTotal * 100) / 100,
          difference,
          match: totalsMatch,
        },
      },
    });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ GODOWN STOCK SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  VOUCHER TYPES SYNC
  Pulls every Voucher Type master (built-in + custom) so the UI can offer them
  under Receipt / Payment / Contra. The parser drops XML attributes, so the
  name is read from LANGUAGENAME.LIST > NAME.LIST > NAME (first entry is the
  real name, the rest are aliases).
=================================================== */
router.get("/voucher-types-sync", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const xml = getVoucherTypesXML(company);
    const responseXML = await sendToTallyViaConnector(companyId, xml, "sync", userId);
    const parsed = await parseXML(responseXML);

    const raw = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.VOUCHERTYPE || [];
    const list = Array.isArray(raw) ? raw : [raw];

    const text = (v) => {
      if (Array.isArray(v)) v = v[0];
      if (v && typeof v === "object") v = v._ ?? null;
      return clean(v);
    };

    const rows = [];
    for (const vt of list) {
      const langList = Array.isArray(vt?.["LANGUAGENAME.LIST"]) ? vt["LANGUAGENAME.LIST"][0] : vt?.["LANGUAGENAME.LIST"];
      const name = text(langList?.["NAME.LIST"]?.NAME) || text(vt?.$?.NAME) || text(vt?.["@NAME"]);
      if (!name) continue;
      rows.push({
        name,
        parent: text(vt?.PARENT),
        numbering: text(vt?.NUMBERINGMETHOD),
        active: String(text(vt?.ISACTIVE) || "Yes").toLowerCase() !== "no"
      });
    }

    // Resolve each type's root built-in type by walking PARENT (a custom type
    // can sit under another custom type). A built-in type has no parent.
    const byName = new Map(rows.map(r => [r.name.toLowerCase(), r]));
    const rootOf = (r) => {
      let cur = r;
      // Built-in types report themselves as their own PARENT, so a type whose
      // parent is itself (or that has none) is the root.
      for (let i = 0; i < 10; i++) {
        if (!cur.parent || cur.parent.toLowerCase() === cur.name.toLowerCase()) return cur.name;
        const next = byName.get(cur.parent.toLowerCase());
        if (!next) return cur.parent;
        cur = next;
      }
      return r.name;
    };

    client = await pool.connect();
    await client.query("BEGIN");

    let inserted = 0, updated = 0;
    for (const r of rows) {
      const base = rootOf(r).toLowerCase();
      const out = await client.query(
        `INSERT INTO app_test.voucher_types (company_id, company_name, name, parent, base_type, is_active, numbering_method, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
         ON CONFLICT (company_id, LOWER(TRIM(name)))
         DO UPDATE SET parent = EXCLUDED.parent, base_type = EXCLUDED.base_type,
                       is_active = EXCLUDED.is_active, numbering_method = EXCLUDED.numbering_method,
                       company_name = EXCLUDED.company_name, updated_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [companyId, company, r.name, r.parent, base, r.active, r.numbering]
      );
      if (out.rows[0].inserted) inserted++; else updated++;
    }

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Voucher types synced successfully",
      company,
      summary: { inserted, updated, total: rows.length }
    });

  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.log("❌ VOUCHER TYPES SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  JOB STATUS BY COMPANY
=================================================== */
router.get("/job-status", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const { companyId } = req.query;
    if (!companyId) {
      return res.status(400).json({ status: "error", message: "companyId is required" });
    }

    const owns = await userOwnsCompany(userId, companyId);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "You do not have access to this company." });
    }

    const result = await pool.query(
      `
      SELECT
          jl.id, jl.job_type, jl.status, jl.created_at, jl.started_at,
          jl.completed_at, jl.error_message,
          c.id as company_id, c.name as company_name
      FROM app_test.job_logs jl
      JOIN app_test.companies c ON c.id = $1::int
      WHERE jl.user_id = $2
        -- /manual and /manual-auto record the id in the payload. The name is
        -- only a fallback for older rows that predate it, since same-named
        -- companies would otherwise show each other's jobs.
        AND (
          jl.payload->>'companyId' = $1::text
          OR (jl.payload->>'companyId' IS NULL AND jl.payload->>'company' = c.name)
        )
      ORDER BY jl.id DESC
      LIMIT 1
      `,
      [companyId, userId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ status: "error", message: "No sync job found" });
    }

    return res.status(200).json({ status: "success", data: result.rows[0] });

  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* ===================================================
  JOB STATUS BY ID

  ASSUMPTION: app_test.job_logs has a user_id column
  (added above via the /manual and /manual-auto inserts).
  If that column doesn't exist yet, run:
    ALTER TABLE app_test.job_logs ADD COLUMN user_id INTEGER;
  and backfill historical rows before enforcing NOT NULL.
=================================================== */
/* ===================================================
  SYNC JOB VIEW
  Shared by GET /status/:jobId and GET /active so both report a sync job
  (steps, stuck flag, message) identically.
=================================================== */
function formatSyncJob(job) {
  // raw_response is written incrementally by sync.worker.js's
  // updateJobProgress() after every step (not just once at the end), so
  // this is real live progress. Parse defensively — an old pre-fix row, or
  // one caught mid-write, could be null/malformed.
  let steps = [];
  if (job.raw_response) {
    try {
      steps = JSON.parse(job.raw_response);
    } catch {
      steps = [];
    }
  }

  // "Stuck" is relative to status: a pending job older than 5 minutes
  // hasn't even been picked up by the worker yet (same 5-minute threshold
  // markStalePendingSyncAsFailed() uses to eventually fail it); a running
  // job with no step progress after 5 minutes is presumably wedged
  // mid-step. Computed off real timestamps so the frontend never has to do
  // its own clock-skew-prone staleness math.
  const STALE_THRESHOLD_MS = 5 * 60 * 1000;
  const now = Date.now();

  const isStuck =
    (job.status === "pending" && now - new Date(job.created_at).getTime() > STALE_THRESHOLD_MS) ||
    (job.status === "running" && job.started_at && now - new Date(job.started_at).getTime() > STALE_THRESHOLD_MS && steps.length === 0);

  return {
    jobId: job.id,
    syncStatus: job.status,
    company: job.payload?.company,
    companyId: job.payload?.companyId ?? null,
    fromYear: job.payload?.fromYear,
    toYear: job.payload?.toYear,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    error: job.error_message,
    steps,
    totalSteps: SYNC_STEP_COUNT,
    // The step in progress: steps are only recorded once finished, so a slow one
    // (ALL LEDGERS saves row by row) would otherwise leave the loader looking frozen.
    currentStep: job.status === "running" ? SYNC_STEP_LABELS[steps.length] ?? null : null,
    isStuck,
    message:
      job.status === "completed" ? "Synchronization completed successfully." :
      job.status === "running" ? "Synchronization is in progress." :
      job.status === "failed" ? "Synchronization failed." :
      "Synchronization is pending."
  };
}

router.get("/status/:jobId", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const { jobId } = req.params;

    const result = await pool.query(
      `
      SELECT id, status, payload, error_message, started_at, completed_at, user_id,
             created_at, raw_response
      FROM app_test.job_logs
      WHERE id = $1
      `,
      [jobId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ status: "error", message: "Job not found" });
    }

    const job = result.rows[0];

    if (Number(job.user_id) !== Number(userId)) {
      return res.status(404).json({ status: "error", message: "Job not found" });
    }

    return res.status(200).json({ status: "success", data: formatSyncJob(job) });

  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* ===================================================
  ACTIVE SYNC — "is a sync running for me right now?"
  A sync can be started with no browser involved: the connector device
  calls /manual itself when a machine is paired or a company is connected.
  The frontend can't be told, so it asks. Returns the newest manual_sync
  job that is pending/running, or finished within the last 2 minutes (so
  the final tick/cross is still shown), or null.

  Matches the caller's own jobs, plus — when companyId is given and the
  caller has access to it — jobs for that company started by a teammate.
  companyId is optional: during first-time pairing the company doesn't
  exist in the browser yet.
=================================================== */
router.get("/active", async (req, res) => {
  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const requestedCompanyId = Number(req.query.companyId) || null;
    let companyFilterId = null;

    if (requestedCompanyId && (await userOwnsCompany(userId, requestedCompanyId))) {
      companyFilterId = requestedCompanyId;
    }

    const result = await pool.query(
      `
      SELECT id, status, payload, error_message, started_at, completed_at,
             created_at, raw_response
      FROM app_test.job_logs
      WHERE job_type = 'manual_sync'
        AND (user_id = $1 OR ($2::text IS NOT NULL AND payload->>'companyId' = $2::text))
        AND (
          status IN ('pending', 'running')
          OR completed_at > NOW() - INTERVAL '2 minutes'
        )
      ORDER BY id DESC
      LIMIT 1
      `,
      [userId, companyFilterId === null ? null : String(companyFilterId)]
    );

    return res.status(200).json({
      status: "success",
      data: result.rows.length ? formatSyncJob(result.rows[0]) : null
    });
  } catch (err) {
    console.log("ACTIVE SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  }
});

/* ===================================================
  COMPANY DETAILS
=================================================== */
router.get("/company-details", async (req, res) => {
  const company = req.query.company;
  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  // The pooled client and its transaction are taken only after Tally has answered,
  // so nothing is held open while the connector works.
  let client = null;

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;


    const companyId = await getCompanyId(userId, company, pool, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, pool);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const companyXML = getCompanyDetailsXML(company);
    const gstXML = getCompanyGSTDetailsXML(company);

    const [companyJobId, gstJobId] = await Promise.all([
      createConnectorSyncJob(companyId, companyXML, "sync", userId),
      createConnectorSyncJob(companyId, gstXML, "sync", userId)
    ]);

    const [companyResponseXML, gstResponseXML] = await Promise.all([
      waitForConnectorSyncJob(companyJobId, userId),
      waitForConnectorSyncJob(gstJobId, userId)
    ]);

    const companyParsed = await parseXML(companyResponseXML);

    const companyData =
      companyParsed?.ENVELOPE?.BODY?.DATA?.TALLYMESSAGE?.COMPANY ||
      companyParsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.COMPANY;

    if (!companyData) throw new Error("No company details found in Tally response");

    const readTallyValue = (value) => {
      if (value === undefined || value === null) return null;
      if (typeof value === "string") return value.trim();
      if (typeof value === "object" && value._ !== undefined) return String(value._).trim();
      if (Array.isArray(value)) return value.length ? readTallyValue(value[0]) : null;
      return null;
    };

    const name = readTallyValue(companyData?.NAME) || company;

    let address = null;
    let addressList = companyData?.["ADDRESS.LIST"];
    if (Array.isArray(addressList)) addressList = addressList[0];
    const rawAddresses = addressList?.ADDRESS;
    if (rawAddresses) {
      const addresses = Array.isArray(rawAddresses) ? rawAddresses : [rawAddresses];
      address = addresses.map((item) => readTallyValue(item)).filter(Boolean).join(", ");
    }

    const email = readTallyValue(companyData?.EMAIL);
    const state = readTallyValue(companyData?.STATENAME) || readTallyValue(companyData?.STATE);
    const gstEnabled = String(readTallyValue(companyData?.ISGSTON) || "").trim().toLowerCase() === "yes";

    const gstParsed = await parseXML(gstResponseXML);

    let taxUnits = gstParsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.TAXUNIT || [];
    if (!Array.isArray(taxUnits)) taxUnits = [taxUnits];

    const gstTaxUnit = taxUnits.find((unit) => {
      const attrs = unit?.$ || {};
      const taxType = String(attrs.TAXTYPE || "").trim().toUpperCase();
      const taxRegistration = String(attrs.TAXREGISTRATION || "").trim();
      const gstNumber = readTallyValue(unit?.GSTREGNUMBER);
      return taxType === "GST" || taxRegistration !== "" || gstNumber !== null;
    });

    let gstin = null;
    if (gstTaxUnit) {
      gstin = readTallyValue(gstTaxUnit?.GSTREGNUMBER);
      if (!gstin) gstin = readTallyValue(gstTaxUnit?.$?.TAXREGISTRATION);
    }

    let gstRegistrationDetails = gstTaxUnit?.["GSTREGISTRATIONDETAILS.LIST"] || null;
    if (Array.isArray(gstRegistrationDetails)) gstRegistrationDetails = gstRegistrationDetails[0];

    const registrationType = readTallyValue(gstRegistrationDetails?.REGISTRATIONTYPE);
    const gstState = readTallyValue(gstRegistrationDetails?.STATE) || state;
    const placeOfSupply = readTallyValue(gstRegistrationDetails?.PLACEOFSUPPLY);
    const effectiveFrom = readTallyValue(gstRegistrationDetails?.FROMDATE);
    const gstr1Periodicity = readTallyValue(gstRegistrationDetails?.GSTR1PERIODICITY);

    // Taken only now that Tally has answered: nothing is held open during the connector wait.
    client = await pool.connect();
    await client.query("BEGIN");

    await client.query(
      `
      INSERT INTO app_test.company_details
      (company_id, company_name, address, state, email, gstin, gst_enabled, gst_registration_type, last_synced_at, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW(), NOW())
      ON CONFLICT (company_id)
      DO UPDATE SET
        company_name = EXCLUDED.company_name,
        address = EXCLUDED.address,
        state = EXCLUDED.state,
        email = EXCLUDED.email,
        gstin = EXCLUDED.gstin,
        gst_enabled = EXCLUDED.gst_enabled,
        gst_registration_type = EXCLUDED.gst_registration_type,
        last_synced_at = NOW(),
        updated_at = NOW()
      `,
      // GST company = has a GSTIN, the same test isNonGstCompany uses for the
      // sales/purchase push, so quotations/challans and pushes agree.
      [companyId, name, address, gstState || state, email, gstin, Boolean(String(gstin || "").trim()), registrationType || null]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      company,
      data: { name, address, email, state: gstState || state, gstEnabled, gstin, registrationType, placeOfSupply, effectiveFrom, gstr1Periodicity }
    });

  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("❌ COMPANY DETAILS ERROR", err);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ===================================================
  PROFIT & LOSS SUMMARY SYNC
=================================================== */
router.get("/profit-loss-summary-sync", async (req, res) => {
  const company = req.query.company;
  const fromDate = req.query.fromDate || null;
  const toDate = req.query.toDate || null;

  if (!company) return res.status(400).json({ status: "error", message: "company query parameter required" });

  const client = await pool.connect();

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    await client.query("BEGIN");

    const companyId = await getCompanyId(userId, company, client, req.query.companyId);
    if (!companyId) throw new Error("Company not found");

    const owns = await userOwnsCompany(userId, companyId, client);
    if (!owns) {
      await client.query("ROLLBACK");
      return res.status(403).json({ status: "error", message: "This company is not paired with your account." });
    }

    const summary = await syncProfitLossSummary(client, { company, companyId, fromDate, toDate, userId });

    await client.query("COMMIT");

    return res.status(200).json({
      status: "success",
      source: "tally",
      message: "Profit & loss summary synced successfully",
      company,
      data: summary
    });

  } catch (err) {
    await client.query("ROLLBACK");
    console.log("❌ PROFIT LOSS SUMMARY SYNC ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    client.release();
  }
});

/* ===================================================
  PROFIT MARGIN
=================================================== */
router.get("/profit-margin", async (req, res) => {
  const companyId = Number(req.query.company_id);
  const fromDate = req.query.fromDate || null;
  const toDate = req.query.toDate || null;

  if (!companyId) {
    return res.status(400).json({ status: "error", message: "company_id query parameter required" });
  }

  const client = await pool.connect();

  try {
    const userId = await requireUser(req, res);
    if (!userId) return;

    const owns = await userOwnsCompany(userId, companyId, client);
    if (!owns) {
      return res.status(403).json({ status: "error", message: "You do not have access to this company." });
    }

    const companyResult = await client.query(
      `SELECT name AS company_name FROM app_test.companies WHERE id = $1`,
      [companyId]
    );

    if (companyResult.rows.length === 0) throw new Error("Company not found");

    const company = companyResult.rows[0].company_name;

    let query, params;
    if (fromDate && toDate) {
      query = `SELECT * FROM app_test.profit_loss_summary WHERE company_id = $1 AND from_date = $2 AND to_date = $3`;
      params = [companyId, fromDate, toDate];
    } else {
      query = `SELECT * FROM app_test.profit_loss_summary WHERE company_id = $1 ORDER BY updated_at DESC LIMIT 1`;
      params = [companyId];
    }

    let existing = await client.query(query, params);

    if (existing.rows.length === 0 || (fromDate && toDate)) {
      await client.query("BEGIN");
      await syncProfitLossSummary(client, { company, companyId, fromDate, toDate, userId });
      await client.query("COMMIT");
      existing = await client.query(query, params);
    }

    const row = existing.rows[0];
    if (!row) {
      return res.status(404).json({ status: "error", message: "No profit & loss summary available." });
    }

    const totalSalesNum = Number(row.total_sales);
    const grossProfitNum = Number(row.gross_profit);
    const grossProfitPercent = totalSalesNum > 0 ? Number(((grossProfitNum / totalSalesNum) * 100).toFixed(2)) : 0;

    return res.status(200).json({
      status: "success",
      company_id: companyId,
      fromDate: row.from_date,
      toDate: row.to_date,
      totalSales: totalSalesNum,
      grossProfit: grossProfitNum,
      grossProfitPercent,
      netResult: Number(row.net_result),
      resultType: row.result_type,
      profitMarginPercent: Number(row.profit_margin_percent),
      lastSyncedAt: row.updated_at
    });

  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.log("❌ PROFIT MARGIN ERROR:", err.message);
    return res.status(500).json({ status: "error", message: err.message });
  } finally {
    client.release();
  }
});
export default router;
