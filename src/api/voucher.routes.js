import express from "express";
import db from "../db/index.js";
import multer from "multer";
import xlsx from "xlsx";
import path from "path";
import { randomUUID } from "crypto";

import { DB_SCHEMA } from "../config/db.js";
import {
  voucherQueue,
  VOUCHER_JOB_OPTIONS,
  getVoucherJobId,
  safeEnqueueVoucher
} from "../queues/voucher.queue.js";
import { formatVoucherDate, checkDuplicateFromDb, validateBankMatchesLedger } from "./voucher.js";
import { suggestLedgersForGroupKeys } from "../services/ledgerEmbedding.js";
import {
  JOB_STATUS,
  deriveFallbackGroupKey,
  setJobStatus,
  deleteJobs,
  enqueueExtraction
} from "../services/statementExtraction.js";
import { resolveUserId } from "../utils/resolveUserId.js";
import { readDateWindow } from "../utils/dateWindow.js";
import { validateSplitParts, paiseToAmount } from "../utils/splitTransaction.js";
import { assertCompanyAccess, assertCompanyRefs, ownedCompaniesSql, resolveOwnedCompanyByName } from "../middleware/companyAccess.middleware.js";
import { validateBillAllocations } from "../services/billAllocations.js";


const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext === ".pdf") return cb(new Error("PDF_NOT_SUPPORTED"));
    if (![".xlsx", ".xls", ".csv"].includes(ext)) return cb(new Error("INVALID_FORMAT"));
    cb(null, true);
  }
});

/* ─────────────────────────────────────────────
   HELPERS
───────────────────────────────────────────── */

function cleanString(val) {
  if (val === null || val === undefined) return "";
  return String(val)
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/[A-Z]$/, "")
    .trim();
}

/* ============================================================
   GENERAL BANK-STATEMENT COLUMN MAPPER

   Every known header variant we've seen across bank exports.
   To support a NEW bank format, just add its header text (any
   case, any spacing) to the relevant array below — nothing else
   in this file needs to change.
   ============================================================ */
const HEADER_ALIASES = {
  date: [
    "date", "txn date", "transaction date", "tran date",
    "transaction dt", "value date", "value dt",
    "txn posted date"   // ICICI (newer export) — fallback after Value Date
  ],
  narration: [
    "narration", "description", "particulars",
    "transaction remarks", "remarks", "transaction particulars"
  ],
  chequeRef: [
    "chq./ref.no.", "chq/ref no.", "chq no", "chq no.",
    "ref no", "ref no.", "cheque number", "chqno", "cheque no",
    "cheque no.",       // IDFC First: "Cheque No." (with trailing period)
    "chq /ref no.",     // Kotak Mahindra: "Chq /Ref No."
    "cheque. no./ref. no."  // ICICI "Detailed Statement" export
  ],
  withdrawal: [
    "withdrawal amt.", "withdrawal amt", "debit", "dr",
    "withdrawal amount(inr)", "withdrawal amount",
    "withdrawal amt (inr)"   // ICICI "Detailed Statement" export
  ],
  deposit: [
    "deposit amt.", "deposit amt", "credit", "cr",
    "deposit amount(inr)", "deposit amount",
    "deposit amt (inr)"      // ICICI "Detailed Statement" export
  ],
  balance: [
    "closing balance", "balance", "balance(inr)", "bal",
    "available balance(inr)", "available balance"   // ICICI (newer export)
  ],
  // NEW: banks that report a single Amount column plus a separate
  // Dr/Cr type flag instead of splitting into two amount columns
  // (e.g. Kotak Mahindra's exports)
  amount: [
    "amount", "transaction amount", "amount(inr)",
    "transaction amount(inr)"   // ICICI (newer export), paired with "Cr/Dr"
  ],
  drCr: ["dr / cr", "dr/cr", "cr/dr", "cr / dr", "type", "transaction type"]
};

// Header names used ONLY to *find* the header row (kept separate from
// HEADER_ALIASES.date since a couple of these, e.g. plain "particulars",
// are too generic to safely double as a date match).
const HEADER_ROW_DETECTORS = [
  ...HEADER_ALIASES.date,
  ...HEADER_ALIASES.withdrawal,
  ...HEADER_ALIASES.deposit
].map(normalizeHeaderKey);

// Case-, space- and punctuation-insensitive: banks vary only in those
// across exports (ICICI "Withdrawal Amount (INR )" vs the alias
// "withdrawal amount(inr)", Axis "DR|CR" vs "dr/cr"), and an exact-text
// miss on the amount columns silently drops every row ("No valid
// transaction rows found").
function normalizeHeaderKey(key) {
  return String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Re-keys a sheet_to_json row (whose keys are the literal, possibly
// whitespace-padded / inconsistently-cased header text) into a row
// keyed by normalized header text. Done once per row instead of
// normalizing on every lookup.
function normalizeRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    out[normalizeHeaderKey(key)] = value;
  }
  return out;
}

// Looks up a field on an already-normalized row using an alias list
// from HEADER_ALIASES. Returns the first non-empty match.
function pickField(normRow, aliasListKey) {
  for (const alias of HEADER_ALIASES[aliasListKey]) {
    const val = normRow[normalizeHeaderKey(alias)];
    if (val !== undefined && val !== null && val !== "") return val;
  }
  return null;
}

function findHeaderRowIndex(sheet) {
  const range = xlsx.utils.decode_range(sheet["!ref"]);
  const dateKeys = HEADER_ALIASES.date.map(normalizeHeaderKey);
  const amountKeys = [
    ...HEADER_ALIASES.withdrawal,
    ...HEADER_ALIASES.deposit,
    ...HEADER_ALIASES.amount
  ].map(normalizeHeaderKey);

  // A real header row has BOTH a date column and an amount column. A single
  // match is not enough: ICICI's preamble contains "Transaction Type: | DR",
  // and "dr" alone used to be mistaken for the header row.
  let fallback = -1;
  for (let r = range.s.r; r <= Math.min(range.e.r, 40); r++) {
    let hasDate = false, hasAmount = false, hits = 0;
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = sheet[xlsx.utils.encode_cell({ r, c })];
      if (cell && typeof cell.v === "string") {
        const val = normalizeHeaderKey(cell.v);
        if (dateKeys.includes(val)) { hasDate = true; hits++; }
        else if (amountKeys.includes(val)) { hasAmount = true; hits++; }
      }
    }
    if (hasDate && hasAmount) return r;
    if (hits >= 2 && fallback < 0) fallback = r;
  }
  return fallback >= 0 ? fallback : 0;
}

const MONTH_NAME_TO_NUM = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

function parseDate(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return raw.toISOString().split("T")[0];
  if (typeof raw === "number") {
    const date = new Date(Math.round((raw - 25569) * 86400 * 1000));
    return date.toISOString().split("T")[0];
  }

  const str = cleanString(String(raw));

  // Numeric formats: DD/MM/YYYY, DD-MM-YYYY — optional trailing time,
  // incl. 12-hour "10:15:32 AM" (cleanString may have clipped the "M")
  const numMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M?)?)?$/i);
  if (numMatch) {
    let [, d, m, y] = numMatch;
    if (y.length === 2) y = "20" + y;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // Month-name formats: DD-Mon-YYYY (e.g. IDFC First: "05-Apr-2025")
  const monMatch = str.match(/^(\d{1,2})[\s\/\-]([A-Za-z]{3,})[\s\/\-](\d{2,4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/);
  if (monMatch) {
    const [, d, monName, yRaw] = monMatch;
    const mNum = MONTH_NAME_TO_NUM[monName.slice(0, 3).toLowerCase()];
    if (mNum) {
      const y = yRaw.length === 2 ? "20" + yRaw : yRaw;
      return `${y}-${String(mNum).padStart(2, "0")}-${d.padStart(2, "0")}`;
    }
  }

  return null;
}

function parseAmount(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === "-") return null;
  if (typeof raw === "number") return raw;
  const num = parseFloat(String(raw).replace(/,/g, "").trim());
  return isNaN(num) ? null : num;
}

// Skip bank separator rows (rows full of *** or ---)
function isSeparatorRow(row) {
  const values = Object.values(row).map((v) =>
    String(v ?? "").trim().replace(/[*\-\s]/g, "")
  );
  return values.every((v) => v === "");
}

/* ===========================
   UNIQUE FILE NAME RESOLVER
=========================== */

async function getUniqueFileName(company_id, fileName) {
  const ext = path.extname(fileName);
  const base = fileName.slice(0, fileName.length - ext.length);
  const rootMatch = base.match(/^(.*) \((\d+)\)$/);
  const root = rootMatch ? rootMatch[1] : base;

  const existing = await db.query(
    `SELECT DISTINCT file_name
     FROM ${DB_SCHEMA}.contra_vouchers
     WHERE company_id = $1
       AND file_name LIKE $2`,
    [company_id, `${root}%${ext}`]
  );
  const existingNames = new Set(existing.rows.map((r) => r.file_name));

  if (!existingNames.has(fileName)) return fileName;

  let n = 1;
  let candidate;
  do {
    candidate = `${root} (${n})${ext}`;
    n++;
  } while (existingNames.has(candidate));

  return candidate;
}

/* ===========================
   DUPLICATE CHECK — DIRECT DB, NO SYNC CALL
=========================== */

async function runDuplicateCheck(voucher) {
  const voucherDateStr =
    voucher.voucher_date instanceof Date
      ? voucher.voucher_date.toISOString().split("T")[0]
      : String(voucher.voucher_date).slice(0, 10);

  let result;
  try {
    result = await checkDuplicateFromDb({
      companyId: voucher.company_id,
      voucherType: voucher.voucher_type,
      voucherTypeName: voucher.voucher_type_name,
      voucherDate: voucherDateStr,
      partyLedger: voucher.party_ledger,
      bankLedger: voucher.bank_ledger,
      amount: voucher.amount
    });
  } catch (dbErr) {
    return { tallyUnreachable: true, message: `duplicate check failed: ${dbErr.message}`, voucher };
  }

  const updated = await db.query(
    `UPDATE ${DB_SCHEMA}.contra_vouchers
     SET duplicate_checked = true,
         duplicate_message = $1,
         status = $2
     WHERE id = $3
     RETURNING *`,
    [
      result.exists ? result.message : null,
      result.exists ? "DUPLICATE_FOUND" : "PENDING",
      voucher.id
    ]
  );

  return {
    exists: result.exists,
    message: result.message,
    matches: result.matches,
    voucher: updated.rows[0]
  };
}

/* ===========================
   CREATE VOUCHER (manual)
=========================== */

router.post("/create", async (req, res) => {
  try {
    const {
      company_id, company_name, voucher_type,
      voucher_number, voucher_date, party_ledger,
      bank_ledger, amount, narration,
      instrument_number, transfer_bank
    } = req.body;

    if (!company_id) {
      return res.status(400).json({ success: false, message: "company_id is required" });
    }

    const result = await db.query(
      `INSERT INTO ${DB_SCHEMA}.contra_vouchers (
        company_id, company_name, voucher_type, voucher_number,
        voucher_date, party_ledger, bank_ledger, amount,
        narration, instrument_number, transfer_bank, status
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'WAITING_LEDGER')
      RETURNING *`,
      [
        company_id, company_name, voucher_type, voucher_number,
        voucher_date, party_ledger, bank_ledger, amount,
        narration, instrument_number, transfer_bank
      ]
    );

    const voucher = result.rows[0];

    if (["FAILED", "failed"].includes(voucher.status)) {
      return res.status(400).json({
        success: false,
        message: voucher.err_message || "Voucher creation failed in Tally",
        data: voucher
      });
    }

    return res.status(202).json({
      success: true,
      message: "Voucher queued for Tally processing",
      data: voucher
    });

  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   PROCESS A SINGLE UPLOADED FILE
=========================== */
async function processStatementFile({ file, company_id, company_name, bank_ledger, bank_name, password }) {
  const originalFileName = file.originalname;
  const fileName = await getUniqueFileName(company_id, originalFileName);
  const wasRenamed = fileName !== originalFileName;

  let workbook;
  try {
    workbook = xlsx.read(file.buffer, {
      type: "buffer",
      cellDates: true,
      password: password || undefined
    });
  } catch (xlsxErr) {
    return {
      file_name: fileName,
      original_file_name: wasRenamed ? originalFileName : undefined,
      renamed: wasRenamed,
      success: false,
      message: "Failed to read Excel file. If it is password protected, provide the correct password."
    };
  }

  const sheet = workbook.Sheets[workbook.SheetNames[0]];

  // ── Bank NAME cross-check — BEFORE any row is touched.
  // Validated against bank_name (the fixed dropdown value, e.g.
  // "HDFC Bank"), NOT bank_ledger (which is a free-form Tally ledger
  // account name and could be anything the user typed there).
  const headerRowIndex = findHeaderRowIndex(sheet);
  const bankCheck = validateBankMatchesLedger(sheet, bank_name, xlsx.utils, headerRowIndex);
  if (!bankCheck.ok) {
    return {
      file_name: fileName,
      original_file_name: wasRenamed ? originalFileName : undefined,
      renamed: wasRenamed,
      success: false,
      bank_mismatch: true,
      detected_bank: bankCheck.detected,
      expected_bank: bankCheck.expected,
      message: bankCheck.message
    };
  }

  // ...rest of the function stays exactly the same

  let rawRows = xlsx.utils.sheet_to_json(sheet, {
    defval: null,
    raw: false,
    range: headerRowIndex
  });

  rawRows = rawRows.filter((row) => !isSeparatorRow(row));

  if (!rawRows.length) {
    return {
      file_name: fileName,
      original_file_name: wasRenamed ? originalFileName : undefined,
      renamed: wasRenamed,
      success: false,
      message: "No data rows found in Excel"
    };
  }

  // Normalize every raw row ONCE up front so every lookup below goes
  // through the alias table instead of a hardcoded bracket key. This is
  // what makes the parser bank-agnostic — see HEADER_ALIASES above.
  const normalizedRows = rawRows.map(normalizeRow);

  const narrationInputs = normalizedRows.map((normRow) => ({
    narration: String(pickField(normRow, "narration") ?? "").trim()
  }));

  // Merchant/group-key extraction runs in the background after upload (see statementExtraction.js);
  // rows are inserted now with only the cheap regex fallback key.
  const enriched = narrationInputs.map(() => ({}));

  await setJobStatus(company_id, fileName, JOB_STATUS.PROCESSING);

  const inserted = [];
  const transactions = [];

  for (const [i, row] of rawRows.entries()) {
    const normRow = normalizedRows[i];

    let withdrawalAmt = parseAmount(pickField(normRow, "withdrawal"));
    let depositAmt = parseAmount(pickField(normRow, "deposit"));

    // Fallback for banks using one Amount column + a Dr/Cr flag
    // instead of separate debit/credit columns
    if (withdrawalAmt === null && depositAmt === null) {
      const combinedAmt = parseAmount(pickField(normRow, "amount"));
      const flag = String(pickField(normRow, "drCr") ?? "").trim().toUpperCase();
      if (combinedAmt !== null && flag) {
        if (flag.startsWith("D")) withdrawalAmt = combinedAmt;
        else if (flag.startsWith("C")) depositAmt = combinedAmt;
      }
    }

    if (withdrawalAmt === null && depositAmt === null) continue;

    const txnDate = parseDate(pickField(normRow, "date"));
    if (!txnDate) continue;

    const narration = String(pickField(normRow, "narration") ?? "").trim() || null;

    const merchantName = enriched[i]?.merchant_name || null;
    let groupKey = enriched[i]?.group_key || null;

    if (!groupKey || groupKey.toLowerCase() === "unknown") {
      const fallbackKey = deriveFallbackGroupKey(narration);
      if (fallbackKey) {
        groupKey = fallbackKey;
      }
    }

    const rawRef = pickField(normRow, "chequeRef") ?? "";
    const chequeRef = cleanString(rawRef) || null;

    transactions.push({
      transaction_date: String(pickField(normRow, "date") ?? "").trim(),
      value_date: String(
        normRow[normalizeHeaderKey("value dt")] ?? normRow[normalizeHeaderKey("value date")] ?? pickField(normRow, "date") ?? ""
      ).trim(),
      narration: narration || "",
      cheque_ref: chequeRef || "",
      withdrawal: withdrawalAmt !== null ? String(withdrawalAmt) : "",
      deposit: depositAmt !== null ? String(depositAmt) : "",
      balance: String(pickField(normRow, "balance") ?? "").trim(),
      merchant_name: merchantName || "",
      group_key: groupKey || ""
    });

    if (withdrawalAmt !== null && withdrawalAmt > 0) {
      const existingDebit = await db.query(
        `SELECT id, status FROM ${DB_SCHEMA}.contra_vouchers
         WHERE company_id = $1 AND bank_ledger = $2 AND file_name = $3
           AND voucher_date = $4 AND amount = $5
           AND debit_credit = 'DEBIT' AND narration IS NOT DISTINCT FROM $6`,
        [company_id, bank_ledger, fileName, txnDate, withdrawalAmt, narration]
      );

      if (existingDebit.rows.length > 0) {
        const ex = existingDebit.rows[0];
        if (ex.status === 'FAILED') {
          const r = await db.query(
            `UPDATE ${DB_SCHEMA}.contra_vouchers
             SET status = 'WAITING_LEDGER', err_message = NULL,
                 instrument_number = $1, voucher_type = NULL, party_ledger = NULL
             WHERE id = $2 RETURNING *`,
            [chequeRef, ex.id]
          );
          inserted.push({ ...r.rows[0], _action: 'reset' });
        } else {
          inserted.push({ ...ex, _action: 'skipped' });
        }
      } else {
        const r = await db.query(
          `INSERT INTO ${DB_SCHEMA}.contra_vouchers
           (company_id, company_name, voucher_date, bank_ledger,
            amount, narration, instrument_number,
            debit_credit, voucher_type, party_ledger, status,
            statement_password, file_name, merchant_name, group_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'DEBIT',NULL,NULL,'WAITING_LEDGER',$8,$9,$10,$11)
           RETURNING *`,
          [company_id, company_name, txnDate, bank_ledger,
           withdrawalAmt, narration, chequeRef, password || null, fileName,
           merchantName, groupKey]
        );
        inserted.push({ ...r.rows[0], _action: 'inserted' });
      }
    }

    if (depositAmt !== null && depositAmt > 0) {
      const existingCredit = await db.query(
        `SELECT id, status FROM ${DB_SCHEMA}.contra_vouchers
         WHERE company_id = $1 AND bank_ledger = $2 AND file_name = $3
           AND voucher_date = $4 AND amount = $5
           AND debit_credit = 'CREDIT' AND narration IS NOT DISTINCT FROM $6`,
        [company_id, bank_ledger, fileName, txnDate, depositAmt, narration]
      );

      if (existingCredit.rows.length > 0) {
        const ex = existingCredit.rows[0];
        if (ex.status === 'FAILED') {
          const r = await db.query(
            `UPDATE ${DB_SCHEMA}.contra_vouchers
             SET status = 'WAITING_LEDGER', err_message = NULL,
                 instrument_number = $1, voucher_type = NULL, party_ledger = NULL
             WHERE id = $2 RETURNING *`,
            [chequeRef, ex.id]
          );
          inserted.push({ ...r.rows[0], _action: 'reset' });
        } else {
          inserted.push({ ...ex, _action: 'skipped' });
        }
      } else {
        const r = await db.query(
  `INSERT INTO ${DB_SCHEMA}.contra_vouchers
   (company_id, company_name, voucher_date, bank_ledger, bank_name,
    amount, narration, instrument_number,
    debit_credit, voucher_type, party_ledger, status,
    statement_password, file_name, merchant_name, group_key)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'CREDIT',NULL,NULL,'WAITING_LEDGER',$9,$10,$11,$12)
   RETURNING *`,
  [company_id, company_name, txnDate, bank_ledger, bank_name,
   depositAmt, narration, chequeRef, password || null, fileName,
   merchantName, groupKey]
);
inserted.push({ ...r.rows[0], _action: 'inserted' });
      }
    }
  }

  if (!inserted.length) {
    await deleteJobs(company_id, [fileName]);
    return {
      file_name: fileName,
      original_file_name: wasRenamed ? originalFileName : undefined,
      renamed: wasRenamed,
      success: false,
      // List the headers we actually saw so an unsupported layout can be
      // added to HEADER_ALIASES without needing the customer's file.
      message:
        "No valid transaction rows found in the file. Columns found: " +
        Object.keys(rawRows[0] || {}).filter((k) => !k.startsWith("__EMPTY")).join(", ")
    };
  }

  await setJobStatus(company_id, fileName, JOB_STATUS.EXTRACTING);
  enqueueExtraction(company_id, fileName);

  const newRows     = inserted.filter(v => v._action === 'inserted');
  const skippedRows = inserted.filter(v => v._action === 'skipped');
  const resetRows   = inserted.filter(v => v._action === 'reset');

  const allDates = inserted.map(v => v.voucher_date).filter(Boolean).sort();

  return {
    file_name: fileName,
    original_file_name: wasRenamed ? originalFileName : undefined,
    renamed: wasRenamed,
    success: true,
    message: `${newRows.length} new, ${skippedRows.length} skipped, ${resetRows.length} reset.` +
      (wasRenamed ? ` (saved as "${fileName}" — a file named "${originalFileName}" already existed for this company)` : ""),
    bank_ledger,
    start_date: allDates[0] || null,
    end_date: allDates[allDates.length - 1] || null,
    total: inserted.length,
    inserted_count: newRows.length,
    skipped_count: skippedRows.length,
    reset_count: resetRows.length,
    debit_count: inserted.filter(v => v.debit_credit === "DEBIT").length,
    credit_count: inserted.filter(v => v.debit_credit === "CREDIT").length,
    data: inserted,
    transactions
  };
}

/* ===========================
   UPLOAD BANK STATEMENT(S) (EXCEL)
=========================== */
router.post(
  "/upload-statement",
  (req, res, next) => {
    upload.array("files")(req, res, (err) => {
      if (err?.message === "PDF_NOT_SUPPORTED") {
        return res.status(415).json({
          success: false,
          message: "PDF files are not supported. Please upload an Excel file (.xls or .xlsx)."
        });
      }
      if (err?.message === "INVALID_FORMAT") {
        return res.status(415).json({
          success: false,
          message: "Invalid format. Only Excel (.xlsx, .xls) or CSV bank statements are allowed."
        });
      }
      if (err) return res.status(400).json({ success: false, message: err.message });
      next();
    });
  },
  async (req, res) => {
    try {
      const { company_id, company_name, bank_ledger, bank_name, password } = req.body;

      if (!req.files || !req.files.length) {
        return res.status(400).json({ success: false, message: "At least one Excel file is required" });
      }
      if (!company_id || !company_name || !bank_ledger) {
        return res.status(400).json({
          success: false,
          message: "company_id, company_name and bank_ledger are required"
        });
      }
      // Multipart body — parsed by multer after the app-level company guard ran.
      if (!(await assertCompanyRefs(req, res, { ids: [company_id], names: [company_name] }))) return;
      if (!bank_name) {
        return res.status(400).json({
          success: false,
          message: "bank_name is required (the bank selected from the dropdown, e.g. \"HDFC Bank\")"
        });
      }

      const results = [];
      for (const file of req.files) {
        try {
          const outcome = await processStatementFile({
            file, company_id, company_name, bank_ledger, bank_name, password
          });
          results.push(outcome);
        } catch (fileErr) {
          console.error(`upload-statement error processing "${file.originalname}":`, fileErr);
          results.push({
            file_name: file.originalname,
            success: false,
            message: fileErr.message
          });
        }
      }

      const anySucceeded = results.some((r) => r.success);

      return res.status(anySucceeded ? 201 : 400).json({
        success: anySucceeded,
        file_count: results.length,
        files: results
      });

    } catch (err) {
      console.error("upload-statement error:", err);
      return res.status(500).json({ success: false, message: err.message });
    }
  }
);

/* ===========================
   GET STATEMENT DETAILS
=========================== */

router.get("/statement-details", async (req, res) => {
  try {
    const { company_id } = req.query;

    if (!company_id) {
      return res.status(400).json({ success: false, message: "company_id is required" });
    }

    const result = await db.query(
      `SELECT
        file_name,
        bank_ledger,
        TO_CHAR(MIN(voucher_date), 'DD-Mon-YYYY') AS start_date,
        TO_CHAR(MAX(voucher_date), 'DD-Mon-YYYY') AS end_date
       FROM ${DB_SCHEMA}.contra_vouchers
       WHERE company_id = $1
         AND file_name IS NOT NULL
       GROUP BY file_name, bank_ledger
       ORDER BY MAX(created_at) DESC`,
      [company_id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: "No statement found for this company"
      });
    }

    const row = result.rows[0];

    return res.status(200).json({
      success: true,
      data: {
        file_name:   row.file_name,
        bank_ledger: row.bank_ledger,
        start_date:  row.start_date,
        end_date:    row.end_date
      }
    });

  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   GET STATEMENT TRANSACTIONS (AI Suggestion shape)
=========================== */

/* Manual retry: re-queue merchant/group-key + embedding extraction for an uploaded statement. */
router.post("/regroup-statement", async (req, res) => {
  try {
    const { company_id, file_name } = req.body || {};
    if (!company_id || !file_name) {
      return res.status(400).json({ success: false, message: "company_id and file_name are required" });
    }

    await setJobStatus(company_id, file_name, JOB_STATUS.EXTRACTING);
    enqueueExtraction(company_id, file_name);

    return res.json({ success: true, queued: true });
  } catch (err) {
    console.error("REGROUP STATEMENT ERROR:", err);
    return res.status(500).json({ success: false, message: "Failed to queue extraction" });
  }
});

/* Bulk-delete uploaded (Excel) statements. A file is skipped, not deleted,
   if any of its vouchers are being pushed to Tally (PENDING). Files already
   pushed (SUCCESS) are only removed when the user confirmed with force: true
   (the vouchers stay in Tally; only the app's statement records are removed). */
router.delete("/statement-files", async (req, res) => {
  try {
    const { company_id, file_names, force } = req.body || {};
    if (!company_id || !Array.isArray(file_names) || file_names.length === 0) {
      return res.status(400).json({ success: false, message: "company_id and file_names are required" });
    }

    const lockStatuses = force === true ? ["PENDING"] : ["SUCCESS", "PENDING"];
    const locked = await db.query(
      `SELECT DISTINCT file_name FROM ${DB_SCHEMA}.contra_vouchers
       WHERE company_id = $1 AND file_name = ANY($2)
         AND status = ANY($3)`,
      [company_id, file_names, lockStatuses]
    );
    const skipped = locked.rows.map((r) => r.file_name);
    const deletable = file_names.filter((f) => !skipped.includes(f));

    let deleted = 0;
    if (deletable.length > 0) {
      const r = await db.query(
        `DELETE FROM ${DB_SCHEMA}.contra_vouchers
         WHERE company_id = $1 AND file_name = ANY($2)`,
        [company_id, deletable]
      );
      deleted = r.rowCount;
      await deleteJobs(company_id, deletable);
      await db.query(
        `DELETE FROM ${DB_SCHEMA}.bank_statement_drafts
         WHERE company_id = $1 AND statement_key = ANY($2)`,
        [company_id, deletable.map((f) => `excel:${f}`)]
      );
    }

    return res.json({ success: true, deleted_files: deletable, skipped_files: skipped, deleted_rows: deleted });
  } catch (err) {
    console.error("STATEMENT FILES DELETE ERROR:", err);
    return res.status(500).json({ success: false, message: "Failed to delete statement files" });
  }
});

/* ===========================
   REVIEW STATEMENT DRAFTS
   Unsent per-row picks (ledger / voucher / narration). statement_key is
   "excel:<file_name>" or "pdf:<document_id>"; row_id is the FE row id.
=========================== */

const DRAFT_FIELDS = ["ledger", "voucher", "narration", "bill_allocations"];

router.get("/statement-drafts", async (req, res) => {
  try {
    const { company_id, statement_key } = req.query;
    if (!company_id || !statement_key) {
      return res.status(400).json({ success: false, message: "company_id and statement_key are required" });
    }

    const result = await db.query(
      `SELECT row_id, ledger, voucher, narration, bill_allocations
       FROM ${DB_SCHEMA}.bank_statement_drafts
       WHERE company_id = $1 AND statement_key = $2`,
      [company_id, statement_key]
    );

    const drafts = {};
    for (const r of result.rows) {
      const d = {};
      for (const f of DRAFT_FIELDS) if (r[f] !== null) d[f] = r[f];
      drafts[r.row_id] = d;
    }
    return res.json({ success: true, drafts });
  } catch (err) {
    console.error("STATEMENT DRAFTS GET ERROR:", err);
    return res.status(500).json({ success: false, message: "Failed to load drafts" });
  }
});

/* Upsert one row's draft. Only the fields present in the body are written,
   so saving a voucher doesn't wipe an earlier ledger pick. */
router.put("/statement-drafts", async (req, res) => {
  try {
    const { company_id, statement_key, row_id } = req.body || {};
    if (!company_id || !statement_key || row_id === undefined || row_id === null || row_id === "") {
      return res.status(400).json({ success: false, message: "company_id, statement_key and row_id are required" });
    }

    const fields = DRAFT_FIELDS.filter((f) => Object.prototype.hasOwnProperty.call(req.body, f));
    if (fields.length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to save" });
    }

    const userId = await resolveUserId(req).catch(() => null);
    const params = [company_id, statement_key, String(row_id), userId];
    const cols = fields.map((f) => {
      const v = req.body[f];
      params.push(v === null || v === undefined ? null
        : typeof v === "object" ? JSON.stringify(v) : String(v));
      return { col: f, ph: `$${params.length}` };
    });

    await db.query(
      `INSERT INTO ${DB_SCHEMA}.bank_statement_drafts
         (company_id, statement_key, row_id, updated_by, ${cols.map((c) => c.col).join(", ")})
       VALUES ($1, $2, $3, $4, ${cols.map((c) => c.ph).join(", ")})
       ON CONFLICT (company_id, statement_key, row_id) DO UPDATE SET
         ${cols.map((c) => `${c.col} = EXCLUDED.${c.col}`).join(", ")},
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
      params
    );

    return res.json({ success: true });
  } catch (err) {
    console.error("STATEMENT DRAFTS SAVE ERROR:", err);
    return res.status(500).json({ success: false, message: "Failed to save draft" });
  }
});

/* Remove drafts for specific rows, or the whole statement if row_ids is omitted. */
router.delete("/statement-drafts", async (req, res) => {
  try {
    const { company_id, statement_key, row_ids } = req.body || {};
    if (!company_id || !statement_key) {
      return res.status(400).json({ success: false, message: "company_id and statement_key are required" });
    }

    const r = Array.isArray(row_ids)
      ? await db.query(
          `DELETE FROM ${DB_SCHEMA}.bank_statement_drafts
           WHERE company_id = $1 AND statement_key = $2 AND row_id = ANY($3)`,
          [company_id, statement_key, row_ids.map(String)]
        )
      : await db.query(
          `DELETE FROM ${DB_SCHEMA}.bank_statement_drafts
           WHERE company_id = $1 AND statement_key = $2`,
          [company_id, statement_key]
        );

    return res.json({ success: true, deleted: r.rowCount });
  } catch (err) {
    console.error("STATEMENT DRAFTS DELETE ERROR:", err);
    return res.status(500).json({ success: false, message: "Failed to delete drafts" });
  }
});

router.get("/statement-files", async (req, res) => {
  try {
    const { company_id } = req.query;
    if (!company_id) {
      return res.status(400).json({ success: false, message: "company_id is required" });
    }

    // Optional financial-year window (from/to): only statements whose transactions overlap it.
    const window = readDateWindow(req.query);
    if (window?.error) {
      return res.status(400).json({ success: false, message: window.error });
    }

    const result = await db.query(
      `SELECT
         cv.file_name,
         MAX(cv.bank_ledger) AS bank_ledger,
         to_char(MIN(cv.voucher_date), 'YYYY-MM-DD') AS start_date,
         to_char(MAX(cv.voucher_date), 'YYYY-MM-DD') AS end_date,
         COUNT(*) FILTER (WHERE cv.status <> 'SPLIT')::int AS total,
         COALESCE(MAX(j.status), 'REVIEW') AS job_status,
         MAX(j.error) AS job_error
       FROM ${DB_SCHEMA}.contra_vouchers cv
       LEFT JOIN ${DB_SCHEMA}.statement_jobs j
         ON j.company_id = cv.company_id AND j.file_name = cv.file_name
       WHERE cv.company_id = $1
         AND cv.file_name IS NOT NULL
       GROUP BY cv.file_name
       ${window ? "HAVING MIN(cv.voucher_date) <= $3::date AND MAX(cv.voucher_date) >= $2::date" : ""}
       ORDER BY cv.file_name ASC`,
      window ? [company_id, window.from, window.to] : [company_id]
    );

    return res.json({ success: true, files: result.rows });
  } catch (err) {
    console.error("STATEMENT FILES ERROR:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch statement files" });
  }
});

router.get("/statement-transactions", async (req, res) => {
  try {
    const { company_id, file_name } = req.query;

    if (!company_id) {
      return res.status(400).json({
        success: false,
        message: "company_id is required"
      });
    }

    const params = [company_id];
    let fileFilterClause = "";
    if (file_name) {
      fileFilterClause = "AND file_name = $2";
      params.push(file_name);
    }

    const result = await db.query(
      `SELECT
        id,
        status,
        voucher_date,
        narration,
        instrument_number,
        amount,
        debit_credit,
        merchant_name,
        group_key,
        file_name,
        bank_ledger
       FROM ${DB_SCHEMA}.contra_vouchers
       WHERE company_id = $1
         AND file_name IS NOT NULL
         AND status <> 'SPLIT'
         ${fileFilterClause}
       ORDER BY
         file_name ASC,
         COALESCE(group_key, 'zzz_ungrouped') ASC,
         voucher_date ASC,
         id ASC`,
      params
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: file_name
          ? `No transactions found for file "${file_name}"`
          : "No statement found for this company"
      });
    }

    const toTxn = (r) => ({
      id: r.id,
      status: r.status,
      transaction_date: r.voucher_date
        ? new Date(r.voucher_date).toISOString().split("T")[0]
        : "",
      narration: r.narration || "",
      cheque_ref: r.instrument_number || "",
      withdrawal: r.debit_credit === "DEBIT" ? String(r.amount) : "",
      deposit: r.debit_credit === "CREDIT" ? String(r.amount) : "",
      merchant_name: r.merchant_name || "",
      group_key: r.group_key || "",
      file_name: r.file_name
    });

    const fileMap = new Map();
    for (const r of result.rows) {
      if (!fileMap.has(r.file_name)) {
        fileMap.set(r.file_name, { file_name: r.file_name, bank_ledger: r.bank_ledger, transactions: [] });
      }
      fileMap.get(r.file_name).transactions.push(toTxn(r));
    }
    const files = [...fileMap.values()].map((f) => ({
      ...f,
      total: f.transactions.length
    }));

    const groupsMap = new Map();
    for (const r of result.rows) {
      const groupKey = r.group_key || "__ungrouped__";
      const key = `${r.file_name}||${groupKey}`;

      if (!groupsMap.has(key)) {
        groupsMap.set(key, {
          group_key: r.group_key || null,
          merchant_name: r.merchant_name || null,
          file_name: r.file_name,
          count: 0,
          total_withdrawal: 0,
          total_deposit: 0,
          transactions: [],
          distinctNarrations: new Set(),
          seenRowKeys: new Set()
        });
      }
      const bucket = groupsMap.get(key);
      const rowKey = [
        (r.narration || "").trim().toLowerCase(),
        r.instrument_number || "",
        r.debit_credit,
        Number(r.amount),
        r.voucher_date ? new Date(r.voucher_date).toISOString().split("T")[0] : ""
      ].join("|");

      bucket.distinctNarrations.add((r.narration || "").trim().toLowerCase());

      if (bucket.seenRowKeys.has(rowKey)) continue;
      bucket.seenRowKeys.add(rowKey);

      const txn = toTxn(r);
      bucket.transactions.push(txn);
      bucket.count += 1;
      if (r.debit_credit === "DEBIT") bucket.total_withdrawal += Number(r.amount) || 0;
      if (r.debit_credit === "CREDIT") bucket.total_deposit += Number(r.amount) || 0;
    }

    const groups = [...groupsMap.values()]
      .filter(g => g.group_key !== null && g.count > 1 && g.distinctNarrations.size > 1)
      .map(({ distinctNarrations, seenRowKeys, ...rest }) => rest)
      .sort((a, b) => b.count - a.count);

    return res.status(200).json({
      success: true,
      file_count: files.length,
      files,
      group_count: groups.length,
      groups
    });

  } catch (err) {
    console.error("statement-transactions error:", err);
    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
});

/* ===========================
   SUGGEST PARTY LEDGER
=========================== */

router.get("/suggest-party-ledger", async (req, res) => {
  try {
    const { company_name, narration } = req.query;

    if (!company_name) {
      return res.status(400).json({
        success: false,
        message: "company_name is required"
      });
    }

    // company_name alone would also match another tenant's same-named
    // company, so pin the suggestions to the caller's own company id.
    const ownedCompanyId = await resolveOwnedCompanyByName(req, company_name);
    if (!ownedCompanyId) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }

    const trimmedNarration = narration && narration.trim() ? narration.trim() : null;
    const normalizedNarration = trimmedNarration ? trimmedNarration.toLowerCase() : null;
    const narrationPattern = trimmedNarration ? `%${trimmedNarration}%` : null;

    const vouchersBranch = narrationPattern
      ? `
        UNION ALL

        SELECT
          party_ledger_name AS party_ledger,
          narration,
          voucher_date
        FROM app_test.vouchers
        WHERE company_name = $1
          AND company_id = $4
          AND party_ledger_name IS NOT NULL
          AND narration ILIKE $2
          AND deleted_at IS NULL
      `
      : "";

    const result = await db.query(
      `
      WITH combined AS (
        SELECT party_ledger, narration, voucher_date
        FROM app_test.contra_vouchers
        WHERE company_name = $1
          AND company_id = $4
          AND party_ledger IS NOT NULL
          AND status = 'SUCCESS'
        ${vouchersBranch}
      )
      SELECT
        party_ledger,
        COUNT(*) AS usage_count,
        MAX(voucher_date) AS last_used,
        MAX(
          CASE
            WHEN $3::text IS NOT NULL AND LOWER(TRIM(narration)) = $3 THEN 2
            WHEN $2::text IS NOT NULL AND narration ILIKE $2 THEN 1
            ELSE 0
          END
        ) AS match_tier
      FROM combined
      GROUP BY party_ledger
      ORDER BY match_tier DESC, usage_count DESC, last_used DESC
      LIMIT 5
      `,
      [company_name, narrationPattern, normalizedNarration, ownedCompanyId]
    );

    if (!result.rows.length) {
      return res.status(200).json({
        success: true,
        suggested_party_ledger: null,
        suggestions: [],
        message: "No prior vouchers found for this company yet — no suggestion available."
      });
    }

    const suggestions = result.rows.map((r) => ({
      party_ledger: r.party_ledger,
      usage_count: Number(r.usage_count),
      last_used: r.last_used,
      match_reason:
        Number(r.match_tier) === 2 ? "this exact narration was used before" :
        Number(r.match_tier) === 1 ? "similar narration" :
        "commonly used for this company"
    }));

    return res.status(200).json({
      success: true,
      suggested_party_ledger: suggestions[0].party_ledger,
      suggestions
    });

  } catch (err) {
    console.error("suggest-party-ledger error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   SUGGEST PARTY LEDGER BY GROUP KEY (embedding similarity)
=========================== */

router.get("/suggest-ledger-by-group-key", async (req, res) => {
  try {
    const { company_id, company_name, group_key } = req.query;

    if ((!company_id && !company_name) || !group_key) {
      return res.status(400).json({
        success: false,
        message: "company_id (or company_name) and group_key are required"
      });
    }

    // Embeddings are keyed on company_id; a name is only resolved among the
    // caller's own companies so it can't reach a same-named company's history.
    const ownedCompanyId = company_id
      ? Number(company_id)
      : await resolveOwnedCompanyByName(req, company_name);
    if (!Number.isInteger(ownedCompanyId) || ownedCompanyId <= 0) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }

    const suggestionMap = await suggestLedgersForGroupKeys(ownedCompanyId, [group_key]);
    const suggestion = suggestionMap.get(group_key) || null;

    return res.status(200).json({
      success: true,
      suggested: !!suggestion?.suggested,
      ledger_name: suggestion?.suggested ? suggestion.ledger_name : null,
      similarity: suggestion?.suggested ? suggestion.similarity : null
    });

  } catch (err) {
    console.error("suggest-ledger-by-group-key error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   GET WAITING LEDGER VOUCHERS
=========================== */

router.get("/waiting-ledger", async (req, res) => {
  try {
    const { company_id, file_name } = req.query;

    if (!company_id) {
      return res.status(400).json({ success: false, message: "company_id is required" });
    }

    const params = [company_id];
    let fileFilterClause = "";
    if (file_name) {
      fileFilterClause = "AND file_name = $2";
      params.push(file_name);
    }

    const result = await db.query(
      `SELECT
        id, company_id, company_name, voucher_type, voucher_number,
        voucher_date, bank_ledger, amount, narration,
        instrument_number, debit_credit, status, created_at,
        merchant_name, group_key, split_parent_id
       FROM ${DB_SCHEMA}.contra_vouchers
       WHERE status = 'WAITING_LEDGER'
         AND company_id = $1
         ${fileFilterClause}
       ORDER BY voucher_date ASC, COALESCE(split_parent_id, id) ASC, id ASC`,
      params
    );

    const rows = result.rows;

    let suggestionMap = new Map();
    if (rows.length) {
      const groupKeys = rows.map((r) => r.group_key);
      suggestionMap = await suggestLedgersForGroupKeys(company_id, groupKeys);
    }

    const data = rows.map((r) => {
      const suggestion = r.group_key ? suggestionMap.get(r.group_key) : null;
      return {
        ...r,
        suggested_party_ledger: suggestion?.suggested ? suggestion.ledger_name : null,
        suggestion_similarity: suggestion?.suggested ? suggestion.similarity : null
      };
    });

    return res.status(200).json({
      success: true,
      count: data.length,
      data
    });

  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   GET ALL VOUCHERS
=========================== */

router.get("/all", async (req, res) => {
  try {
    const { company_id } = req.query;
    // company_id used to be optional here, which returned every company's
    // vouchers when omitted.
    if (!company_id) {
      return res.status(400).json({ success: false, message: "company_id is required" });
    }
    const result = await db.query(
      `SELECT * FROM ${DB_SCHEMA}.contra_vouchers
       WHERE company_id = $1
       ORDER BY id DESC`,
      [company_id]
    );
    return res.status(200).json({ success: true, data: result.rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   GET VOUCHERS BY PARTY LEDGER + VOUCHER TYPE
=========================== */

router.get("/filter", async (req, res) => {
  try {
    const { company_id, party_ledger, voucher_type } = req.query;

    if (!company_id) {
      return res.status(400).json({ success: false, message: "company_id is required" });
    }

    const conditions = ["company_id = $1"];
    const values = [company_id];
    let idx = 2;

    if (party_ledger) {
      conditions.push(`party_ledger ILIKE $${idx++}`);
      values.push(`%${party_ledger}%`);
    }

    if (voucher_type) {
      const allowed = ["payment", "receipt", "contra"];
      if (!allowed.includes(voucher_type.toLowerCase())) {
        return res.status(400).json({
          success: false,
          message: "Invalid voucher_type. Allowed: payment, receipt, contra"
        });
      }
      conditions.push(`voucher_type = $${idx++}`);
      values.push(voucher_type.toLowerCase());
    }

    const result = await db.query(
      `SELECT
        id, company_id, company_name,
        voucher_type, voucher_number, voucher_date,
        bank_ledger, party_ledger, amount,
        narration, instrument_number, debit_credit,
        status, created_at, merchant_name, group_key
       FROM ${DB_SCHEMA}.contra_vouchers
       WHERE ${conditions.join(" AND ")}
       ORDER BY voucher_date DESC, id DESC`,
      values
    );

    return res.status(200).json({
      success: true,
      count: result.rowCount,
      data: result.rows
    });

  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   ASSIGN party_ledger + voucher_type — CORE LOGIC (shared)

   ★ CHANGED: the UPDATE now also writes force_push = forcePushFlag.
   Previously forcePushFlag only skipped the duplicate check on THIS
   request — it never persisted anything, so when the job actually
   ran on the worker, voucher.force_push was still falsy and the
   worker re-ran checkDuplicateFromDb from scratch, undoing the force.
   Explicitly writing it either way (true OR false) also means a
   voucher that was previously force-pushed and later bounces back to
   WAITING_LEDGER/FAILED doesn't silently keep a stale force_push=true.
=========================== */
/* bill_allocations on a push item: null / [] mean "none". Anything else is
   validated (validateBillAllocations) and stored as JSON, or rejected. */
const hasBillAllocations = (a) => (Array.isArray(a) ? a.length > 0 : a != null);
const BILL_ALLOCATIONS_RECEIPT_ONLY = "bill_allocations only allowed on receipts";

export async function assignPartyLedger(vouchers, forcePushFlag, userId) {
  const allowed = ["payment", "receipt", "contra"];

  const queued = [];
  const duplicates = [];
  const tallyUnreachable = [];
  const notFound = [];
  const invalid = [];

  /* The parts of a split are ONE bank transaction, so they go to Tally as one
     Payment / Receipt with every part's ledger on it (same path as "club"),
     not as one voucher per part. All parts must be sent together. Contra parts
     can't be clubbed and are pushed individually as before. */
  const numericIds = vouchers
    .map(v => Number(v?.id))
    .filter(n => Number.isInteger(n));
  const splitInfo = new Map(); // id -> split_parent_id
  if (numericIds.length) {
    const sp = await db.query(
      `SELECT id, split_parent_id FROM ${DB_SCHEMA}.contra_vouchers
       WHERE id = ANY($1::int[]) AND split_parent_id IS NOT NULL`,
      [numericIds]
    );
    for (const r of sp.rows) splitInfo.set(Number(r.id), String(r.split_parent_id));
  }

  const splitGroups = new Map(); // parent id -> batch items
  const rest = [];
  for (const v of vouchers) {
    const parent = splitInfo.get(Number(v?.id));
    const type = String(v?.voucher_type || "").toLowerCase();
    if (parent && v.party_ledger && ["payment", "receipt"].includes(type)) {
      if (!splitGroups.has(parent)) splitGroups.set(parent, []);
      splitGroups.get(parent).push(v);
    } else {
      rest.push(v);
    }
  }

  for (const [parentId, items] of splitGroups) {
    const kids = await db.query(
      `SELECT id FROM ${DB_SCHEMA}.contra_vouchers
       WHERE split_parent_id = $1 AND status IN ('WAITING_LEDGER', 'FAILED')`,
      [parentId]
    );
    const batchIds = new Set(items.map(v => Number(v.id)));
    const missingPart = kids.rows.some(k => !batchIds.has(Number(k.id)));
    const types = new Set(items.map(v => String(v.voucher_type).toLowerCase()));
    if (missingPart || types.size > 1 || kids.rows.length !== items.length) {
      const reason = types.size > 1
        ? "All parts of a split must use the same voucher type"
        : "All parts of a split must be sent together";
      for (const v of items) invalid.push({ id: v.id, reason });
      continue;
    }

    const out = await clubVoucherRows(items, forcePushFlag, userId);
    if (out.body.success) {
      queued.push(...out.body.ids.map(String));
    } else if (out.body.duplicate) {
      duplicates.push(...(out.body.duplicates || []));
    } else if (out.status === 503) {
      for (const v of items) tallyUnreachable.push({ id: v.id, message: out.body.message });
    } else if (out.status === 404) {
      for (const v of items) notFound.push(v.id);
    } else {
      for (const v of items) invalid.push({ id: v.id, reason: out.body.message });
    }
  }

  for (const v of rest) {
    if (!v.id || !v.party_ledger || !v.voucher_type) {
      invalid.push({ id: v.id ?? null, reason: "Missing id, party_ledger, or voucher_type", input: v });
      continue;
    }

    if (!Number.isInteger(Number(v.id))) {
      invalid.push({ id: v.id, reason: `id must be a numeric voucher id, got "${v.id}"` });
      continue;
    }

    if (!allowed.includes(v.voucher_type.toLowerCase())) {
      invalid.push({ id: v.id, reason: `Invalid voucher_type "${v.voucher_type}". Allowed: payment, receipt, contra` });
      continue;
    }

    const isContra = v.voucher_type.toLowerCase() === "contra";

    // Bill allocations: receipts only, and they must add up to the amount
    // stored on the row (never an amount from the request body).
    let billAllocationsJson = null;
    if (hasBillAllocations(v.bill_allocations)) {
      if (v.voucher_type.toLowerCase() !== "receipt") {
        invalid.push({ id: v.id, reason: BILL_ALLOCATIONS_RECEIPT_ONLY });
        continue;
      }
      const amt = await db.query(
        `SELECT amount FROM ${DB_SCHEMA}.contra_vouchers
         WHERE id = $1
           AND status IN ('WAITING_LEDGER', 'FAILED')
           AND company_id IN (${ownedCompaniesSql("$2")})`,
        [v.id, userId]
      );
      if (!amt.rows.length) {
        notFound.push(v.id);
        continue;
      }
      const check = validateBillAllocations(v.bill_allocations, amt.rows[0].amount);
      if (!check.ok) {
        invalid.push({ id: v.id, reason: check.error });
        continue;
      }
      billAllocationsJson = check.allocations.length ? JSON.stringify(check.allocations) : null;
    }

    // Optional Tally voucher type name (e.g. "Fees Receipt") under the base
    // type. Only accepted if it is a synced type of this company whose root
    // is the chosen base type; the base type still drives the ledger entries.
    let typeName = String(v.voucher_type_name ?? "").trim() || null;
    if (typeName && typeName.toLowerCase() === v.voucher_type.toLowerCase()) typeName = null;
    if (typeName) {
      const vt = await db.query(
        `SELECT vt.name
           FROM ${DB_SCHEMA}.voucher_types vt
           JOIN ${DB_SCHEMA}.contra_vouchers cv ON cv.company_id = vt.company_id
          WHERE cv.id = $1
            AND cv.company_id IN (${ownedCompaniesSql("$3")})
            AND LOWER(TRIM(vt.name)) = LOWER(TRIM($2))
            AND vt.base_type = $4
            AND vt.is_active = true`,
        [v.id, typeName, userId, v.voucher_type.toLowerCase()]
      );
      if (!vt.rows.length) {
        invalid.push({ id: v.id, reason: `Voucher type "${typeName}" is not a ${v.voucher_type} type in this company. Sync voucher types and retry.` });
        continue;
      }
      typeName = vt.rows[0].name;
    }

      const result = await db.query(
    `UPDATE ${DB_SCHEMA}.contra_vouchers
     SET
       party_ledger  = $1,
       voucher_type  = $2,
       transfer_bank = $3,
       force_push    = $4,
       user_id       = $5,
       voucher_type_name = $7,
       bill_allocations  = $8::jsonb,
       status        = 'PENDING'
     WHERE id = $6
       AND status IN ('WAITING_LEDGER', 'FAILED')
       AND company_id IN (${ownedCompaniesSql("$5")})
     RETURNING *`,
    [v.party_ledger, v.voucher_type.toLowerCase(),
     isContra ? v.party_ledger : null, forcePushFlag, userId, v.id, typeName,
     billAllocationsJson]
  );

    if (result.rows.length === 0) {
      notFound.push(v.id);
      continue;
    }

    let voucher = result.rows[0];

    if (!forcePushFlag) {
      const duplicateOutcome = await runDuplicateCheck(voucher);

      if (duplicateOutcome.tallyUnreachable) {
        await db.query(
          `UPDATE ${DB_SCHEMA}.contra_vouchers SET status = 'WAITING_LEDGER' WHERE id = $1`,
          [v.id]
        );
        tallyUnreachable.push({ id: v.id, message: duplicateOutcome.message });
        continue;
      }

      if (duplicateOutcome.exists) {
        duplicates.push({
          id: v.id,
          message: duplicateOutcome.message,
          matches: duplicateOutcome.matches
        });
        continue;
      }

      voucher = duplicateOutcome.voucher;
    }

    await safeEnqueueVoucher(v.id);
    queued.push(v.id);
  }

  if (queued.length === 0 && duplicates.length === 0 &&
      tallyUnreachable.length === 0 && invalid.length === vouchers.length &&
      notFound.length === 0) {
    return {
      status: 400,
      body: { success: false, message: "All items in the batch were invalid", invalid }
    };
  }

  if (queued.length === 0 && duplicates.length === 0 &&
      tallyUnreachable.length === 0 && invalid.length === 0 &&
      notFound.length === vouchers.length) {
    return {
      status: 404,
      body: { success: false, message: "No matching WAITING_LEDGER or FAILED vouchers found" }
    };
  }

  if (vouchers.length === 1 && duplicates.length === 1) {
    return {
      status: 409,
      body: {
        success: false,
        duplicate: true,
        message: duplicates[0].message,
        matches: duplicates[0].matches,
        nextSteps: {
          confirmPush: `POST /voucher/${duplicates[0].id}/confirm-push`,
          cancelPush: `POST /voucher/${duplicates[0].id}/cancel-push`
        }
      }
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      message: `${queued.length} queued, ${duplicates.length} duplicate(s) found, ` +
        `${tallyUnreachable.length} skipped (duplicate-check error), ` +
        `${notFound.length} not found, ${invalid.length} invalid`,
      queued,
      duplicates,
      tallyUnreachable,
      notFound,
      invalid,
      ...(duplicates.length
        ? { nextSteps: "For each id in `duplicates`, call POST /voucher/:id/confirm-push or POST /voucher/:id/cancel-push" }
        : {})
    }
  };
}

/* ===========================
   ASSIGN party_ledger + voucher_type (single OR bulk) — CANONICAL ROUTE
=========================== */
router.put("/party-ledger", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }

    const forcePushFlag = req.body.forcePush === true;
    const vouchers = Array.isArray(req.body.vouchers)
      ? req.body.vouchers
      : [{ id: req.body.id, party_ledger: req.body.party_ledger, voucher_type: req.body.voucher_type, voucher_type_name: req.body.voucher_type_name }];

    if (!vouchers.length || !vouchers[0]?.id) {
      return res.status(400).json({
        success: false,
        message: "Provide either { id, party_ledger, voucher_type } or { vouchers: [...] }"
      });
    }

    const { status, body } = await assignPartyLedger(vouchers, forcePushFlag, userId);
    return res.status(status).json(body);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: err.message });
  }
});
/* ===========================
   PDF STATEMENT ROWS → VOUCHERS
   PDF transactions live only in the OCR service, so they have no voucher id.
   Before they can be pushed to Tally they are materialised here as
   WAITING_LEDGER contra_vouchers rows (file_name NULL, so they never show up
   as Excel statements), then sent through the normal bulk-party-ledger path.
   Idempotent: the same row finds its existing voucher instead of adding one.
   Body: { company_id, bank_ledger, rows: [{ row_id, date: "DD-MM-YYYY",
   narration, amount, drcr: "Dr"|"Cr" }] } → { success, ids: { row_id: voucher_id } }
=========================== */
router.post("/pdf-ingest", async (req, res) => {
  try {
    const { company_id, bank_ledger, rows } = req.body || {};

    if (!company_id || !String(bank_ledger || "").trim() || !Array.isArray(rows) || !rows.length) {
      return res.status(400).json({
        success: false,
        message: "company_id, bank_ledger and a non-empty rows[] are required"
      });
    }
    if (rows.length > 2000) {
      return res.status(400).json({ success: false, message: "Too many rows in one request" });
    }
    if (!(await assertCompanyAccess(req, res, company_id))) return;

    const co = await db.query(`SELECT name FROM ${DB_SCHEMA}.companies WHERE id = $1`, [company_id]);
    const companyName = co.rows[0]?.name || null;

    const ids = {};
    const invalid = [];
    const claimed = new Set(); // identical rows in one statement map to distinct vouchers

    for (const r of rows) {
      const rowId = String(r?.row_id ?? "");
      const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(r?.date ?? "").trim());
      const amount = Number(String(r?.amount ?? "").replace(/,/g, ""));
      const drcr = r?.drcr === "Cr" ? "CREDIT" : r?.drcr === "Dr" ? "DEBIT" : null;

      if (!rowId || !m || !(amount > 0) || !drcr) {
        invalid.push({ id: rowId || null, reason: "Row needs row_id, a DD-MM-YYYY date, a positive amount and Dr/Cr" });
        continue;
      }
      const txnDate = `${m[3]}-${m[2]}-${m[1]}`;
      const narration = r.narration && r.narration !== "—" ? String(r.narration) : "";

      const existing = await db.query(
        `SELECT id FROM ${DB_SCHEMA}.contra_vouchers
         WHERE company_id = $1 AND bank_ledger = $2 AND file_name IS NULL
           AND voucher_date = $3 AND amount = $4 AND debit_credit = $5
           AND narration IS NOT DISTINCT FROM $6
           AND split_parent_id IS NULL AND status <> 'SPLIT'
         ORDER BY id ASC`,
        [company_id, bank_ledger, txnDate, amount, drcr, narration]
      );
      const reuse = existing.rows.find(x => !claimed.has(String(x.id)));
      if (reuse) {
        claimed.add(String(reuse.id));
        ids[rowId] = reuse.id;
        continue;
      }

      const ins = await db.query(
        `INSERT INTO ${DB_SCHEMA}.contra_vouchers
         (company_id, company_name, voucher_date, bank_ledger, amount, narration,
          debit_credit, voucher_type, party_ledger, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,NULL,'WAITING_LEDGER')
         RETURNING id`,
        [company_id, companyName, txnDate, bank_ledger, amount, narration, drcr]
      );
      claimed.add(String(ins.rows[0].id));
      ids[rowId] = ins.rows[0].id;
    }

    if (!Object.keys(ids).length) {
      return res.status(400).json({ success: false, message: "None of the rows could be prepared for Tally", invalid });
    }
    return res.json({ success: true, ids, invalid });
  } catch (err) {
    console.error("PDF INGEST ERROR:", err);
    return res.status(500).json({ success: false, message: "Could not prepare PDF transactions for Tally" });
  }
});

/* Which PDF rows were already split? A PDF row has no voucher until it is
   split or sent, so its split parent is found the same way pdf-ingest finds a
   voucher: by date / amount / Dr-Cr / narration. Returns the parts per row_id. */
router.post("/pdf-split-lookup", async (req, res) => {
  try {
    const { company_id, bank_ledger, rows } = req.body || {};
    if (!company_id || !String(bank_ledger || "").trim() || !Array.isArray(rows)) {
      return res.status(400).json({ success: false, message: "company_id, bank_ledger and rows[] are required" });
    }
    if (rows.length > 2000) {
      return res.status(400).json({ success: false, message: "Too many rows in one request" });
    }
    if (!(await assertCompanyAccess(req, res, company_id))) return;

    const splits = {};
    const claimed = new Set();
    for (const r of rows) {
      const rowId = String(r?.row_id ?? "");
      const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(r?.date ?? "").trim());
      const amount = Number(String(r?.amount ?? "").replace(/,/g, ""));
      const drcr = r?.drcr === "Cr" ? "CREDIT" : r?.drcr === "Dr" ? "DEBIT" : null;
      if (!rowId || !m || !(amount > 0) || !drcr) continue;
      const narration = r.narration && r.narration !== "—" ? String(r.narration) : "";

      const parents = await db.query(
        `SELECT id FROM ${DB_SCHEMA}.contra_vouchers
         WHERE company_id = $1 AND bank_ledger = $2 AND file_name IS NULL
           AND voucher_date = $3 AND amount = $4 AND debit_credit = $5
           AND narration IS NOT DISTINCT FROM $6 AND status = 'SPLIT'
         ORDER BY id ASC`,
        [company_id, bank_ledger, `${m[3]}-${m[2]}-${m[1]}`, amount, drcr, narration]
      );
      const parent = parents.rows.find(x => !claimed.has(String(x.id)));
      if (!parent) continue;
      claimed.add(String(parent.id));

      const kids = await db.query(
        `SELECT ${SPLIT_ROW_COLUMNS} FROM ${DB_SCHEMA}.contra_vouchers
         WHERE split_parent_id = $1 ORDER BY id ASC`,
        [parent.id]
      );
      if (kids.rows.length) splits[rowId] = { parentId: parent.id, children: kids.rows };
    }
    return res.json({ success: true, splits });
  } catch (err) {
    console.error("PDF SPLIT LOOKUP ERROR:", err);
    return res.status(500).json({ success: false, message: "Could not look up splits" });
  }
});

/* ===========================
   BACKWARD-COMPATIBLE ALIASES (temporary)
=========================== */
router.put("/bulk-party-ledger", async (req, res) => {
  try {
    const userId = await resolveUserId(req);

    if (!userId) {
      return res.status(404).json({
        success: false,
        message: "No profile found for this account"
      });
    }

    const forcePushFlag = req.body.forcePush === true;
    const vouchers = Array.isArray(req.body.vouchers)
      ? req.body.vouchers
      : [];

    if (!vouchers.length) {
      return res.status(400).json({
        success: false,
        message:
          "vouchers[] array is required. Each item needs: id, party_ledger, voucher_type"
      });
    }

    const { status, body } = await assignPartyLedger(
      vouchers,
      forcePushFlag,
      userId
    );

    return res.status(status).json(body);
  } catch (err) {
    console.error(err);
    return res.status(500).json({
      success: false,
      message: err.message
    });
  }
});

/* ===========================
   CLUB — several same-date, same-side bank rows → ONE Payment / Receipt

   Every row gets the same club_group_id. Only the leader (lowest id) is
   enqueued; pushVoucher.worker.js builds one voucher from the whole group
   and keeps every member's status in step with the leader.
   Body: { vouchers: [{ id, party_ledger }], forcePush? }
=========================== */
const resp = (status, body) => ({ status, body });

/* Core of POST /club, also used when the parts of a split are sent together.
   Returns { status, body }. */
async function clubVoucherRows(rawItems, forcePushFlag, userId) {
  const items = Array.isArray(rawItems) ? rawItems : [];

  if (items.length < 2) {
    return resp(400, { success: false, message: "Select 2 or more transactions to club" });
  }
  const bad = items.find(v => !Number.isInteger(Number(v?.id)) || !String(v?.party_ledger || "").trim());
  if (bad) {
    return resp(400, { success: false, message: "Each item needs a numeric id and a party_ledger" });
  }

  const ids = items.map(v => Number(v.id));
  if (new Set(ids).size !== ids.length) {
    return resp(400, { success: false, message: "Duplicate ids in request" });
  }
  // Keyed by string: pg returns bigint ids as strings.
  const ledgerById = new Map(items.map(v => [String(Number(v.id)), String(v.party_ledger).trim()]));

  const found = await db.query(
    `SELECT * FROM ${DB_SCHEMA}.contra_vouchers
     WHERE id = ANY($1::int[])
       AND status IN ('WAITING_LEDGER', 'FAILED')
       AND company_id IN (${ownedCompaniesSql("$2")})
     ORDER BY id ASC`,
    [ids, userId]
  );

  if (found.rows.length !== ids.length) {
    const foundIds = new Set(found.rows.map(r => Number(r.id)));
    return resp(404, {
      success: false,
      message: "Some transactions were not found or are already sent",
      notFound: ids.filter(id => !foundIds.has(id))
    });
  }

  const rows = found.rows;
  const dateKey = (d) => (d instanceof Date ? d.toISOString().split("T")[0] : String(d).slice(0, 10));
  const same = (fn) => new Set(rows.map(fn)).size === 1;

  if (!same(r => r.company_id) || !same(r => r.bank_ledger)) {
    return resp(400, { success: false, message: "All transactions must belong to the same company and bank ledger" });
  }
  if (!same(r => dateKey(r.voucher_date))) {
    return resp(400, { success: false, message: "All selected transactions must be on the same date" });
  }
  if (!same(r => String(r.debit_credit || "").toUpperCase())) {
    return resp(400, { success: false, message: "Cannot club debit and credit transactions together" });
  }

  const voucherType = String(rows[0].debit_credit || "").toUpperCase() === "CREDIT" ? "receipt" : "payment";
  const clubGroupId = randomUUID();
  const leaderId = rows[0].id;

  // Bill allocations are per row: the worker writes one party line per
  // member for that member's own amount, so each member's lines are checked
  // against ITS amount in the DB and stored on ITS row. One bad member
  // rejects the whole group (never push half a voucher).
  const allocsById = new Map(items.map(v => [String(Number(v.id)), v.bill_allocations]));
  const allocationsJsonById = new Map();
  for (const r of rows) {
    const allocs = allocsById.get(String(r.id));
    if (!hasBillAllocations(allocs)) continue;
    if (voucherType !== "receipt") {
      return resp(400, { success: false, message: BILL_ALLOCATIONS_RECEIPT_ONLY });
    }
    const check = validateBillAllocations(allocs, r.amount);
    if (!check.ok) {
      return resp(400, { success: false, message: `Transaction ${r.id}: ${check.error}` });
    }
    allocationsJsonById.set(String(r.id), JSON.stringify(check.allocations));
  }

  // Assign ledgers + group in one transaction so a half-built club can't
  // be picked up by the worker.
  const client = await db.connect();
  let updated;
  try {
    await client.query("BEGIN");
    updated = [];
    for (const r of rows) {
      const u = await client.query(
        `UPDATE ${DB_SCHEMA}.contra_vouchers
         SET party_ledger   = $1,
             voucher_type   = $2,
             transfer_bank  = NULL,
             force_push     = $3,
             user_id        = $4,
             club_group_id  = $5,
             bill_allocations = $7::jsonb,
             status         = 'PENDING',
             updated_at     = NOW()
         WHERE id = $6
         RETURNING *`,
        [ledgerById.get(String(r.id)), voucherType, forcePushFlag, userId, clubGroupId, r.id,
         allocationsJsonById.get(String(r.id)) ?? null]
      );
      updated.push(u.rows[0]);
    }
    await client.query("COMMIT");
  } catch (txErr) {
    await client.query("ROLLBACK");
    throw txErr;
  } finally {
    client.release();
  }

  // Duplicate check per row — any hit stops the whole club so the user
  // can deselect it; the rest go back to WAITING_LEDGER untouched.
  if (!forcePushFlag) {
    const duplicates = [];
    for (const v of updated) {
      const outcome = await runDuplicateCheck(v);
      if (outcome.tallyUnreachable) {
        await releaseClub(clubGroupId);
        return resp(503, { success: false, message: outcome.message });
      }
      if (outcome.exists) {
        duplicates.push({ id: v.id, message: outcome.message, matches: outcome.matches });
      }
    }
    if (duplicates.length) {
      await releaseClub(clubGroupId, duplicates.map(d => d.id));
      return resp(409, {
        success: false,
        duplicate: true,
        message: `${duplicates.length} transaction(s) already exist in Tally`,
        duplicates
      });
    }
  }

  const queue = await safeEnqueueVoucher(leaderId);

  return resp(202, {
    success: true,
    message: `${rows.length} transactions queued as 1 ${voucherType} voucher`,
    leaderId,
    clubGroupId,
    voucherType,
    ids: rows.map(r => r.id),
    queue
  });
}

router.post("/club", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }
    const { status, body } = await clubVoucherRows(req.body.vouchers, req.body.forcePush === true, userId);
    return res.status(status).json(body);
  } catch (err) {
    console.error("Club vouchers error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Undo a club that won't be pushed: duplicate rows stay DUPLICATE_FOUND
// (set by runDuplicateCheck), everything else returns to WAITING_LEDGER.
async function releaseClub(clubGroupId, keepDuplicateIds = []) {
  await db.query(
    `UPDATE ${DB_SCHEMA}.contra_vouchers
     SET club_group_id = NULL,
         status = CASE WHEN id = ANY($2::int[]) THEN status ELSE 'WAITING_LEDGER' END,
         updated_at = NOW()
     WHERE club_group_id = $1`,
    [clubGroupId, keepDuplicateIds]
  );
}

/* ===========================
   SPLIT — one waiting bank row → 2+ rows that add up to the original

   The original stays as status 'SPLIT' (hidden from every waiting list, kept
   so undo and statement re-upload still recognise it). Each part is a normal
   WAITING_LEDGER row that points back through split_parent_id and is pushed
   to Tally on its own, as any other row.
   Body: { id, parts: [{ amount, narration? }] }
=========================== */
const SPLIT_ROW_COLUMNS = `id, company_id, voucher_date, bank_ledger, amount, narration,
  instrument_number, debit_credit, status, merchant_name, group_key, split_parent_id`;

router.post("/split", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }

    const id = Number(req.body?.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ success: false, message: "A numeric transaction id is required" });
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");

      // Lock the row so two splits (or a split and a send) can't race.
      const found = await client.query(
        `SELECT * FROM ${DB_SCHEMA}.contra_vouchers
         WHERE id = $1
           AND company_id IN (${ownedCompaniesSql("$2")})
         FOR UPDATE`,
        [id, userId]
      );
      const row = found.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, message: "Transaction not found" });
      }
      if (row.status !== "WAITING_LEDGER") {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "Only transactions that are still pending can be split" });
      }
      if (row.split_parent_id) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "This transaction is already part of a split. Undo that split first" });
      }

      const check = validateSplitParts(req.body?.parts, row.amount);
      if (!check.ok) {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message: check.message });
      }

      await client.query(
        `UPDATE ${DB_SCHEMA}.contra_vouchers SET status = 'SPLIT', updated_at = NOW() WHERE id = $1`,
        [id]
      );

      const children = [];
      for (const part of check.parts) {
        const inserted = await client.query(
          `INSERT INTO ${DB_SCHEMA}.contra_vouchers
             (company_id, company_name, voucher_date, bank_ledger, bank_name, debit_credit,
              instrument_number, file_name, statement_password, merchant_name, group_key,
              amount, narration, status, split_parent_id)
           SELECT company_id, company_name, voucher_date, bank_ledger, bank_name, debit_credit,
                  instrument_number, file_name, statement_password, merchant_name, group_key,
                  $2::numeric, COALESCE(NULLIF($3, ''), narration), 'WAITING_LEDGER', id
           FROM ${DB_SCHEMA}.contra_vouchers
           WHERE id = $1
           RETURNING ${SPLIT_ROW_COLUMNS}`,
          [id, paiseToAmount(part.paise), part.narration]
        );
        children.push(inserted.rows[0]);
      }

      await client.query("COMMIT");
      return res.status(201).json({
        success: true,
        message: `Split into ${children.length} transactions`,
        parentId: id,
        children
      });
    } catch (txErr) {
      await client.query("ROLLBACK");
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("Split transaction error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* UNDO a split: drop the parts, bring the original back to WAITING_LEDGER.
   Refused once any part has left the waiting list (queued / sent / failed). */
router.post("/split/:id/undo", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }

    const parentId = Number(req.params.id);
    if (!Number.isInteger(parentId)) {
      return res.status(400).json({ success: false, message: "A numeric transaction id is required" });
    }

    const client = await db.connect();
    try {
      await client.query("BEGIN");

      const found = await client.query(
        `SELECT * FROM ${DB_SCHEMA}.contra_vouchers
         WHERE id = $1 AND status = 'SPLIT'
           AND company_id IN (${ownedCompaniesSql("$2")})
         FOR UPDATE`,
        [parentId, userId]
      );
      const parent = found.rows[0];
      if (!parent) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, message: "Split not found" });
      }

      const kids = await client.query(
        `SELECT id, status FROM ${DB_SCHEMA}.contra_vouchers
         WHERE split_parent_id = $1
         FOR UPDATE`,
        [parentId]
      );
      if (kids.rows.some(k => k.status !== "WAITING_LEDGER")) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "Some parts were already sent to Tally, so this split can't be undone" });
      }
      const kidIds = kids.rows.map(k => String(k.id));

      await client.query(`DELETE FROM ${DB_SCHEMA}.contra_vouchers WHERE split_parent_id = $1`, [parentId]);
      const restored = await client.query(
        `UPDATE ${DB_SCHEMA}.contra_vouchers
         SET status = 'WAITING_LEDGER', updated_at = NOW()
         WHERE id = $1
         RETURNING ${SPLIT_ROW_COLUMNS}`,
        [parentId]
      );
      // Unsent ledger/voucher picks made on the parts are meaningless now
      if (parent.file_name && kidIds.length) {
        await client.query(
          `DELETE FROM ${DB_SCHEMA}.bank_statement_drafts
           WHERE company_id = $1 AND statement_key = $2 AND row_id = ANY($3::text[])`,
          [parent.company_id, `excel:${parent.file_name}`, kidIds]
        );
      }

      await client.query("COMMIT");
      return res.json({
        success: true,
        message: "Split undone",
        removedIds: kidIds,
        restored: restored.rows[0]
      });
    } catch (txErr) {
      await client.query("ROLLBACK");
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error("Undo split error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.put("/:id/party-ledger", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }

    const forcePushFlag = req.body.forcePush === true;
    const vouchers = [{
      id: Number(req.params.id),
      party_ledger: req.body.party_ledger,
      voucher_type: req.body.voucher_type,
      voucher_type_name: req.body.voucher_type_name
    }];

    const { status, body } = await assignPartyLedger(vouchers, forcePushFlag, userId);
    return res.status(status).json(body);

  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   CONFIRM PUSH

   ★ CHANGED: now also sets force_push = true in the same UPDATE that
   flips status → PENDING. This is the actual fix for the infinite
   duplicate loop — without it, the worker re-ran checkDuplicateFromDb
   once the queued job started and flipped the voucher straight back
   to DUPLICATE_FOUND.
=========================== */

router.post("/:id/confirm-push", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }

    const voucherId = Number(req.params.id);

    const result = await db.query(
      `UPDATE ${DB_SCHEMA}.contra_vouchers
       SET status = 'PENDING',
           force_push = true,
           user_id = $2
       WHERE id = $1
         AND status IN ('WAITING_LEDGER', 'FAILED', 'DUPLICATE_FOUND')
         AND company_id IN (${ownedCompaniesSql("$2")})
       RETURNING *`,
      [voucherId, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Voucher not found or not currently awaiting duplicate confirmation"
      });
    }

    const enqueueResult = await safeEnqueueVoucher(voucherId);

    return res.status(202).json({
      success: true,
      message: "Push confirmed — voucher queued for Tally",
      data: result.rows[0],
      queue: enqueueResult
    });

  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   CANCEL PUSH
=========================== */

router.post("/:id/cancel-push", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }

    const voucherId = Number(req.params.id);

    // Ownership first — the queued job must not be removed for a voucher
    // that belongs to another company.
    const owned = await db.query(
      `SELECT 1 FROM ${DB_SCHEMA}.contra_vouchers
       WHERE id = $1 AND company_id IN (${ownedCompaniesSql("$2")})`,
      [voucherId, userId]
    );
    if (owned.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Voucher not found" });
    }

    const jobId = getVoucherJobId(voucherId);
    const existingJob = await voucherQueue.getJob(jobId);

    let jobRemoved = false;
    if (existingJob) {
      const state = await existingJob.getState();
      if (state !== "active") {
        await existingJob.remove();
        jobRemoved = true;
      }
    }

    const result = await db.query(
      `UPDATE ${DB_SCHEMA}.contra_vouchers
       SET status = 'CANCELLED'
       WHERE id = $1
         AND status IN ('DUPLICATE_FOUND', 'PENDING', 'WAITING_LEDGER')
       RETURNING *`,
      [voucherId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Voucher not found or cannot be cancelled in its current state"
      });
    }

    return res.status(200).json({
      success: true,
      jobRemoved,
      data: result.rows[0]
    });

  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/* ===========================
   GET SINGLE VOUCHER
=========================== */

router.get("/:id", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    if (!userId) {
      return res.status(404).json({ success: false, message: "No profile found for this account" });
    }

    const result = await db.query(
      `SELECT * FROM ${DB_SCHEMA}.contra_vouchers
       WHERE id = $1 AND company_id IN (${ownedCompaniesSql("$2")})`,
      [req.params.id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Voucher not found" });
    }

    return res.status(200).json({ success: true, data: result.rows[0] });

  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

export default router;