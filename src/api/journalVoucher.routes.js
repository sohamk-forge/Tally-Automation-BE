import express from "express";

import pool from "../db/index.js";

import { DB_SCHEMA } from "../config/db.js";

import { journalVoucherQueue } from "../queues/journalVoucher.queue.js";

import { resolveUserId } from "../utils/resolveUserId.js";

import { assertCompanyRefs } from "../middleware/companyAccess.middleware.js";

const router = express.Router();

const ALLOWED_VOUCHER_TYPES = ["Journal"];

const badRequest = (res, message, extra = {}) =>
  res.status(400).json({ success: false, message, ...extra });

// Auth: mounted behind requireSessionAndCompany() in app.js, which has
// already authenticated the caller and checked that company_id belongs to
// them. resolveUserId() maps whichever auth method was used to the LOCAL
// numeric users.id — req.session.getUserId() alone is the SuperTokens UUID,
// which created_by (integer) and the connector lookups can't use.
router.post("/push/journal-voucher", async (req, res) => {
  try {
    const userId = await resolveUserId(req);

    if (!userId) {
      return res.status(404).json({
        success: false,
        message: "No profile found for this account"
      });
    }

    const {
      company_id,
      company,
      voucher_date,
      voucher_number,
      voucher_type = "Journal",
      narration,
      entries
    } = req.body;

    // -----------------------------
    // BASIC VALIDATION
    // -----------------------------

    const companyId = Number(company_id);

    if (!Number.isInteger(companyId) || companyId <= 0) {
      return badRequest(res, "A valid company_id is required");
    }

    // Same contract as the other push routes: both company_id and company
    // are mandatory.
    if (typeof company !== "string" || !company.trim()) {
      return badRequest(res, "company is required");
    }

    // Belt and braces next to the app-level guard: ownership of company_id,
    // and that company names the SAME company as company_id.
    if (
      !(await assertCompanyRefs(req, res, {
        ids: [companyId],
        names: [company]
      }))
    ) {
      return;
    }

    if (
      typeof voucher_date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(voucher_date) ||
      Number.isNaN(Date.parse(voucher_date)) ||
      new Date(voucher_date).toISOString().slice(0, 10) !== voucher_date
    ) {
      return badRequest(res, "voucher_date must be a valid date (YYYY-MM-DD)");
    }

    if (!ALLOWED_VOUCHER_TYPES.includes(voucher_type)) {
      return badRequest(
        res,
        `voucher_type must be one of: ${ALLOWED_VOUCHER_TYPES.join(", ")}`
      );
    }

    if (!Array.isArray(entries)) {
      return badRequest(res, "entries must be an array");
    }

    if (entries.length < 2) {
      return badRequest(res, "Journal voucher needs at least two entries");
    }

    // -----------------------------
    // VALIDATE ENTRIES
    // -----------------------------

    let totalDebit = 0;
    let totalCredit = 0;
    const cleanEntries = [];

    for (const entry of entries) {
      const ledgerName = String(entry?.ledger_name ?? "").trim();

      if (!ledgerName) {
        return badRequest(res, "ledger_name is required");
      }

      const amount = Number(entry.amount);

      // Number.isFinite also rejects NaN ("abc") and Infinity, which
      // sail through a plain `<= 0` check.
      if (!Number.isFinite(amount) || amount <= 0) {
        return badRequest(res, "amount must be a number greater than zero");
      }

      const type = String(entry.type || entry.entry_type || "").toLowerCase();

      if (!["debit", "credit"].includes(type)) {
        return badRequest(res, "type must be debit or credit");
      }

      if (type === "debit") {
        totalDebit += amount;
      } else {
        totalCredit += amount;
      }

      cleanEntries.push({
        ledgerName,
        amount,
        type,
        description: entry.description || null
      });
    }

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return badRequest(res, "Debit and Credit must be equal", {
        totalDebit,
        totalCredit
      });
    }

    // -----------------------------
    // COMPANY NAME FROM DB, NOT THE CLIENT
    // -----------------------------

    // The name goes straight into <SVCURRENTCOMPANY>; trusting the request
    // body for it would let the stored id and the Tally company disagree.
         
   const companyResult = await pool.query(
      `SELECT name, financial_year_start, financial_year_end
      FROM ${DB_SCHEMA}.companies
      WHERE id = $1
     LIMIT 1`,
      [companyId]
   );

const companyRecord = companyResult.rows[0];
const companyName = companyRecord?.name;

if (!companyName) {
  return res.status(404).json({
    success: false,
    message: `Company not found: ${companyId}`
  });
}

// Convert the database's stored date to YYYY-MM-DD. 
  
 const parseFinancialYear = (value) => {
  const year = String(value ?? "").trim();

  if (!/^\d{4}$/.test(year)) {
    return null;
  }

  return Number(year);
 };

const startYear = parseFinancialYear(
  companyRecord.financial_year_start
);

const endYear = parseFinancialYear(
  companyRecord.financial_year_end
);

if (
  startYear === null ||
  endYear === null ||
  endYear !== startYear + 1
) {
  return res.status(500).json({
    success: false,
    message: "Company financial year is missing or invalid."
  });
}

// Indian financial-year convention: 1 April to 31 March.
const periodStart = `${startYear}-04-01`;
const periodEnd = `${endYear}-03-31`;

// voucher_date has already been validated above.
if (voucher_date < periodStart || voucher_date > periodEnd) {
  return res.status(400).json({
    success: false,
    message: "Voucher date is outside the company's accounting period.",
    voucher_date,
    allowed_period: {
      start: periodStart,
      end: periodEnd
    }
  });
}




      //DECIMAL VALIDATION HERE
    for (let i = 0; i < entries.length; i++) {
      const amount = entries[i].amount;

      if (
        typeof amount !== "number" ||
        !Number.isFinite(amount)
      ) {
        return res.status(400).json({
          status: "error",
          message: `Entry ${i + 1}: amount must be a valid number.`
        });
      }

      if (
        Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-8
      ) {
        return res.status(400).json({
          status: "error",
          message: `Entry ${i + 1}: amount cannot have more than two decimal places.`,
          field: `entries[${i}].amount`,
          received_amount: amount
        });
      }
    }


    // -----------------------------
    // CHECK LEDGER NAMES IN DATABASE
    // -----------------------------

  const requestedLedgerNames = [
  ...new Set(cleanEntries.map((entry) => entry.ledgerName))
  ];

    const ledgerResult = await pool.query(
     `
     SELECT ledger_name
     FROM ${DB_SCHEMA}.all_ledger_details
     WHERE company_id = $1
     AND deleted_at IS NULL
     `,
    [companyId]
  );

// Normalize case, line breaks and extra spaces.
   const normalizeLedgerName = (name) =>
     String(name ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

   const existingLedgers = new Set(
    ledgerResult.rows.map((row) =>
    normalizeLedgerName(row.ledger_name)
   )
  );

   const missingLedgers = requestedLedgerNames.filter(
      (name) => !existingLedgers.has(normalizeLedgerName(name))
   );

// Stop if any ledger is missing.
   if (missingLedgers.length > 0) {
    return res.status(400).json({
    success: false,
    message:
      "Journal voucher not created. The following ledger(s) do not exist in the database.",
    company_id: companyId,
    missing_ledgers: missingLedgers
     });
  }

  // If every ledger exists, continue to INSERT VOUCHER + ENTRIES.

    // -----------------------------
    // INSERT VOUCHER + ENTRIES (ONE TRANSACTION)
    // -----------------------------

    const client = await pool.connect();
    let voucherId;

    try {
      await client.query("BEGIN");

      const voucherResult = await client.query(
        `
        INSERT INTO ${DB_SCHEMA}.push_journal_vouchers
        (
          company_id,
          company_name,
          voucher_date,
          voucher_number,
          voucher_type,
          narration,
          status,
          created_by,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, NOW(), NOW())
        RETURNING id
        `,
        [
          companyId,
          companyName,
          voucher_date,
          voucher_number || null,
          voucher_type,
          narration || null,
          userId
        ]
      );

      voucherId = voucherResult.rows[0].id;

      for (const entry of cleanEntries) {
        await client.query(
          `
          INSERT INTO ${DB_SCHEMA}.push_journal_voucher_entries
          (
            voucher_id,
            ledger_name,
            amount,
            entry_type,
            description,
            created_at,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
          `,
          [
            voucherId,
            entry.ledgerName,
            entry.amount,
            entry.type,
            entry.description
          ]
        );
      }

      await client.query("COMMIT");
    } catch (insertError) {
      await client.query("ROLLBACK").catch(() => {});
      throw insertError;
    } finally {
      client.release();
    }

    // -----------------------------
    // ADD BULLMQ JOB
    // -----------------------------

    let job;

    try {
      job = await journalVoucherQueue.add(
        "push-journal-voucher",
        { voucherId, userId },
        {
          attempts: 5,
          backoff: { type: "exponential", delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 100
        }
      );
    } catch (queueError) {
      // The rows are committed but nothing will ever process them — say so
      // instead of leaving a voucher 'pending' forever.
      await pool.query(
        `
        UPDATE ${DB_SCHEMA}.push_journal_vouchers
        SET status = 'failed', error_message = $1, updated_at = NOW()
        WHERE id = $2
        `,
        [`Could not queue voucher: ${queueError.message}`, voucherId]
      );

      console.error("Journal voucher enqueue error:", queueError);

      return res.status(503).json({
        success: false,
        message: "Could not queue the journal voucher. Please retry.",
        voucherId
      });
    }

    return res.status(202).json({
      success: true,
      message: "Journal voucher queued successfully",
      voucherId,
      jobId: job.id,
      status: "pending",
      totalDebit,
      totalCredit
    });
  } catch (error) {
    console.error("Journal voucher API error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to create journal voucher"
    });
  }
});

// Status of a pushed journal voucher, polled by the form until Tally answers.
router.get("/push/journal-voucher/:id/status", async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const id = Number(req.params.id);
    if (!userId || !Number.isInteger(id)) return badRequest(res, "Invalid voucher id");

    const { rows } = await pool.query(
      `
      SELECT id, status, voucher_number, error_message, tally_response
      FROM ${DB_SCHEMA}.push_journal_vouchers
      WHERE id = $1 AND created_by = $2
      `,
      [id, userId]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: "Voucher not found" });

    const v = rows[0];
    // Tally's import response carries the new voucher's id; numbers it assigns
    // itself aren't echoed back, so fall back to that id.
    const lastVchId = /<LASTVCHID>\s*(\d+)\s*<\/LASTVCHID>/i.exec(v.tally_response || "")?.[1];

    return res.json({
      success: true,
      voucherId: v.id,
      status: v.status,
      voucherNumber: v.voucher_number || null,
      tallyVoucherId: lastVchId && lastVchId !== "0" ? lastVchId : null,
      errorMessage: v.error_message || null
    });
  } catch (error) {
    console.error("Journal voucher status error:", error);
    return res.status(500).json({ success: false, message: "Failed to read voucher status" });
  }
});

export default router;
