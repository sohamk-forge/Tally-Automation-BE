import { Worker } from "bullmq";
import IORedis from "ioredis";
import { spawn } from "child_process";
import path from "path";

import pool from "../db/index.js";
import {
  voucherQueue,
  VOUCHER_QUEUE_NAME,
  VOUCHER_JOB_OPTIONS,
  getVoucherJobId,
  safeEnqueueVoucher
} from "../queues/voucher.queue.js";

import { formatVoucherDate, checkDuplicateFromDb, toIsoDate } from "../api/voucher.js";
import { createConnectorJob } from "../services/connectorJob.service.js";
import { resolveTallyOwner } from "../services/connectorOwner.service.js";
import { guardVoucherXml, formatGuardMessage } from "../services/voucherMastersGuard.js";
import { ensureVoucherNumber } from "../services/voucherNumbering.service.js";
import { checkCompanyReady } from "../services/companyProfile.service.js";

const connection = new IORedis({
  host: process.env.REDIS_HOST || "127.0.0.1",
  password: process.env.REDIS_PASSWORD || undefined,
  port: Number(process.env.REDIS_PORT || 6379),
  maxRetriesPerRequest: null
});

/*
====================================
TEMPORARY ERROR DETECTION
====================================
*/

function isTemporaryVoucherError(error) {
  const code = String(error?.code || "").toUpperCase();
  const message = String(error?.message || "").toLowerCase();

  return [
    "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "ECONNABORTED"
  ].includes(code) ||
    message.includes("connection timeout") ||
    message.includes("timeout") ||
    message.includes("network") ||
    message.includes("fetch failed") ||
    message.includes("socket hang up") ||
    message.includes("econnreset") ||
    message.includes("econnrefused") ||
    message.includes("econnaborted") ||
    message.includes("etimedout");
}

/*
====================================
BUILD LEDGERS BY VOUCHER TYPE
====================================
*/

// contra_vouchers.bill_allocations (jsonb) — pg normally returns an array,
// but tolerate a JSON string. Empty / missing → null so the caller adds no
// key and the payload (and XML) stays exactly as before.
function parseBillAllocations(value, voucherId) {
  if (value == null || value === "") return null;
  let list = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      throw new Error(`Voucher ${voucherId} has unreadable bill_allocations`);
    }
  }
  return Array.isArray(list) && list.length ? list : null;
}

// Receipt party line only: attach that row's own bill allocations, if any.
function withBillAllocations(line, voucher) {
  const bills = parseBillAllocations(voucher.bill_allocations, voucher.id);
  return bills ? { ...line, bill_allocations: bills } : line;
}

export function buildLedgers(voucher, amount) {
  if (voucher.voucher_type === "payment") {
    return [
      {
        ledger_name: voucher.party_ledger,
        amount: -amount,
        is_positive: true
      },
      {
        ledger_name: voucher.bank_ledger,
        amount: amount,
        is_positive: false,
        bank_allocation: {
          bank_name: voucher.bank_ledger,
          party_name: voucher.party_ledger,
          instrument_number: voucher.instrument_number || ""
        }
      }
    ];
  }

  if (voucher.voucher_type === "receipt") {
    return [
      withBillAllocations({
        ledger_name: voucher.party_ledger,
        amount: amount,
        is_positive: false
      }, voucher),
      {
        ledger_name: voucher.bank_ledger,
        amount: -amount,
        is_positive: true,
        bank_allocation: {
          bank_name: voucher.bank_ledger,
          party_name: voucher.party_ledger,
          instrument_number: voucher.instrument_number || ""
        }
      }
    ];
  }

  if (voucher.voucher_type === "contra") {
    const destinationBank = voucher.transfer_bank || voucher.party_ledger;

    if (!destinationBank) {
      throw new Error(`Contra voucher ${voucher.id} is missing transfer_bank / party_ledger`);
    }

    // CREDIT (deposit) row: money came INTO the statement bank from the
    // other bank, so the statement bank is debited and the other bank credited.
    if (String(voucher.debit_credit || "").toUpperCase() === "CREDIT") {
      return [
        {
          ledger_name: voucher.bank_ledger,
          amount: -amount,
          is_positive: true,
          bank_allocation: {
            bank_name: voucher.bank_ledger,
            party_name: destinationBank,
            instrument_number: voucher.instrument_number || ""
          }
        },
        {
          ledger_name: destinationBank,
          amount: amount,
          is_positive: false
        }
      ];
    }

    // DEBIT (withdrawal) row: money left the statement bank to the other bank.
    return [
      {
        ledger_name: voucher.bank_ledger,
        amount: amount,
        is_positive: false
      },
      {
        ledger_name: destinationBank,
        amount: -amount,
        is_positive: true,
        bank_allocation: {
          bank_name: destinationBank,
          party_name: voucher.bank_ledger,
          instrument_number: voucher.instrument_number || ""
        }
      }
    ];
  }

  throw new Error(`Unknown voucher_type: ${voucher.voucher_type}`);
}

/*
====================================
BUILD LEDGERS FOR A CLUBBED VOUCHER

One Payment / Receipt for the whole group: one party line per bank row
(same ledger twice stays as two lines, not summed), and the bank ledger
carries one bank allocation per row.
====================================
*/

export function buildClubLedgers(group) {
  const leader = group[0];
  if (!["payment", "receipt"].includes(leader.voucher_type)) {
    throw new Error(`Club ${leader.club_group_id}: only payment/receipt can be clubbed, got ${leader.voucher_type}`);
  }
  const isPayment = leader.voucher_type === "payment";
  // Payment: party Dr (negative, deemed positive), bank Cr. Receipt flips.
  const partySign = isPayment ? -1 : 1;

  const ledgers = [];
  let total = 0;
  const allocations = [];

  for (const v of group) {
    if (!v.party_ledger) {
      throw new Error(`Club ${leader.club_group_id}: voucher ${v.id} has no party_ledger`);
    }
    const amount = Number(v.amount);
    total += amount;
    const partyLine = {
      ledger_name: v.party_ledger,
      amount: partySign * amount,
      is_positive: isPayment
    };
    // Receipt: each member's party line carries that member's own bills.
    ledgers.push(isPayment ? partyLine : withBillAllocations(partyLine, v));
    allocations.push({
      bank_name: leader.bank_ledger,
      party_name: v.party_ledger,
      instrument_number: v.instrument_number || "",
      amount: -partySign * amount
    });
  }

  ledgers.push({
    ledger_name: leader.bank_ledger,
    amount: -partySign * total,
    is_positive: !isPayment,
    bank_allocations: allocations
  });

  return ledgers;
}

async function setStatusForIds(ids, status, message) {
  const setErr = status === "FAILED" ? ", err_message = $2" : "";
  await pool.query(
    `UPDATE app_test.contra_vouchers
     SET status = $1, tally_response = $2${setErr}, updated_at = NOW()
     WHERE id = ANY($3::int[])`,
    [status, message, ids]
  );
}

/*
====================================
RUN PYTHON — XML GENERATION ONLY

Generates the voucher XML and returns it as a string. Nothing in this
function makes a network call — delivery to Tally happens entirely on
the user's machine via the connector app.
====================================
*/

function runPythonForXml(payload) {
  return new Promise((resolve, reject) => {
    const pythonFile = path.join(process.cwd(), "src", "python", "VoucherGenerator.py");
    const python = spawn(process.env.PYTHON_BIN || "python", [pythonFile, JSON.stringify(payload)]);

    let xmlData = "";
    let errorData = "";

    python.stdout.on("data", (data) => {
      const output = data.toString();
      console.log("PYTHON OUTPUT:", output);
      xmlData += output;
    });

    python.stderr.on("data", (data) => {
      const error = data.toString();
      console.log("PYTHON ERROR:", error);
      errorData += error;
    });

    python.on("close", (code) => {
      console.log("Python Exit Code:", code);
      if (code !== 0) {
        return reject(
          Object.assign(
            new Error(errorData || "Python process failed"),
            { isPythonError: true, errorData }
          )
        );
      }
      resolve(xmlData);
    });

    python.on("error", reject);
  });
}

/*
====================================
STARTUP: MARK STALE PENDING AS FAILED
====================================
*/

async function markStalePendingAsFailed() {
  const result = await pool.query(
    `UPDATE app_test.contra_vouchers
     SET
       status = 'FAILED',
       tally_response = 'Upload interrupted / Worker restarted',
       updated_at = NOW()
     WHERE status = 'PENDING'
       AND updated_at < NOW() - INTERVAL '5 minutes'
     RETURNING id`
  );
  // Accepted by Tally but never confirmed (backend restarted mid read-back):
  // release them so the user can re-push instead of waiting forever.
  const unconfirmed = await pool.query(
    `UPDATE app_test.contra_vouchers
     SET status = 'FAILED',
         err_message = 'Could not confirm the voucher in Tally. Check Tally, then re-push.',
         updated_at = NOW()
     WHERE status = 'PENDING_CONNECTOR'
       AND updated_at < NOW() - INTERVAL '15 minutes'
     RETURNING id`
  );
  console.log(`Released ${unconfirmed.rowCount} unconfirmed vouchers as failed`);
  console.log(`Marked ${result.rowCount} stale pending vouchers as failed`);
}

/*
====================================
ENQUEUE ALL PENDING VOUCHERS
====================================
*/

async function enqueuePendingVoucherJobs() {
  const result = await pool.query(
    `SELECT id FROM app_test.contra_vouchers
     WHERE status = 'PENDING'
     ORDER BY id ASC`
  );

  let enqueuedCount = 0;

  for (const row of result.rows) {
    const { action } = await safeEnqueueVoucher(row.id);
    if (action === "enqueued") enqueuedCount++;
  }

  console.log(`Enqueued ${enqueuedCount} of ${result.rowCount} pending voucher jobs (rest already queued/active)`);
}

/*
====================================
WORKER
====================================
*/

const worker = new Worker(
  VOUCHER_QUEUE_NAME,
  async (job) => {
    const { voucherId } = job.data;

    const result = await pool.query(
      `SELECT * FROM app_test.contra_vouchers WHERE id = $1`,
      [voucherId]
    );

    const voucher = result.rows[0];

    if (!voucher) {
      console.error(`Voucher ${voucherId} not found`);
      return { voucherId, status: "not_found" };
    }

    if (voucher.status === "CANCELLED") {
      console.log(`🚫 Voucher ${voucherId} was cancelled — skipping push`);
      return { voucherId, status: "cancelled" };
    }

    // Clubbed rows: only the leader (lowest id) pushes, for the whole group.
    let group = [voucher];
    if (voucher.club_group_id) {
      const groupResult = await pool.query(
        `SELECT * FROM app_test.contra_vouchers WHERE club_group_id = $1 ORDER BY id ASC`,
        [voucher.club_group_id]
      );
      group = groupResult.rows;
      if (group[0].id !== voucher.id) {
        console.log(`[VOUCHER] ${voucherId} is a member of club ${voucher.club_group_id} — leader ${group[0].id} pushes it`);
        return { voucherId, status: "club_member" };
      }
    }
    const isClub = group.length > 1;
    const memberIds = group.map(v => v.id);

    // How this voucher type numbers itself must be known from the first sync. Without it the
    // push would guess (and a Manual type would land in Import Exceptions), so stop and say why.
    // A row with no chosen Tally type uses the built-in one (Payment / Receipt / Contra).
    const builtInTypeName = String(voucher.voucher_type || "").trim().replace(/^./, c => c.toUpperCase());
    const ready = await checkCompanyReady(voucher.company_id, {
      typeName: String(voucher.voucher_type_name || "").trim() || builtInTypeName,
      companyName: voucher.company_name
    });
    if (!ready.ok) {
      console.warn(`⚠️ Voucher ${voucherId} not pushed — company profile incomplete`, ready.problems);
      await setStatusForIds(memberIds, "FAILED", ready.message);
      return { voucherId, status: "failed", error: ready.message };
    }

    console.log("");
    console.log("================================");
    console.log(`[VOUCHER] Processing voucher ID ${voucher.id}`);
    console.log(`   Type: ${voucher.voucher_type} | Amount: ${voucher.amount}`);
    console.log(`   Party: ${voucher.party_ledger} | Bank: ${voucher.bank_ledger}`);
    console.log("================================");

    try {
      const amount = Number(voucher.amount);
      const formattedDate = formatVoucherDate(voucher.voucher_date, voucher.id);

      // Pre-push duplicate re-check — DB only. Skipped if force_push
      // was explicitly set (see confirm-push route in voucher.routes.js).
      // Clubs are checked row-by-row in POST /voucher/club instead.
      if (!voucher.force_push && !isClub) {
        const voucherDateStr =
          voucher.voucher_date instanceof Date
            ? toIsoDate(voucher.voucher_date)
            : String(voucher.voucher_date).slice(0, 10);

        const dup = await checkDuplicateFromDb({
          companyId: voucher.company_id,
          voucherType: voucher.voucher_type,
          voucherTypeName: voucher.voucher_type_name,
          voucherDate: voucherDateStr,
          partyLedger: voucher.party_ledger,
          bankLedger: voucher.bank_ledger,
          amount
        });

        if (dup.exists) {
          await pool.query(
            `UPDATE app_test.contra_vouchers
             SET status = 'DUPLICATE_FOUND', duplicate_checked = true, duplicate_message = $1, updated_at = NOW()
             WHERE id = $2`,
            [dup.message, voucherId]
          );
          console.log(`⚠️ Duplicate found for voucher ${voucherId} at push time — waiting on confirm-push/cancel-push`);
          return { voucherId, status: "duplicate_found" };
        }

        await pool.query(
          `UPDATE app_test.contra_vouchers SET duplicate_checked = true, duplicate_message = NULL WHERE id = $1`,
          [voucherId]
        );
      }

      // Generate XML only. Nothing gets pushed from the server.
      const ledgers = isClub ? buildClubLedgers(group) : buildLedgers(voucher, amount);
      // Manual / "Automatic (Manual Override)" Tally types don't number
      // themselves on import — without a number the voucher lands in Import
      // Exceptions. Assigned once and saved, so a retry reuses it.
      const voucherNumber = await ensureVoucherNumber(voucher);
      const payload = {
        company: voucher.company_name,
        voucher_type: voucher.voucher_type,
        // Tally voucher type name chosen in the UI; only the XML header changes.
        voucher_type_name: voucher.voucher_type_name || "",
        voucher_number: voucherNumber || "",
        date: formattedDate,
        party_ledger: voucher.party_ledger,
        narration: isClub
          ? group.map(v => v.narration).filter(Boolean).join(" | ")
          : (voucher.narration || ""),
        ledgers
      };

      console.log("📤 Generating XML for payload:", JSON.stringify(payload, null, 2));

      let xml = await runPythonForXml(payload);

      // Payment / Receipt / Contra had no master check at all: a party or
      // bank ledger missing from the target Tally company went straight in
      // and came back as "Referenced master is missing". Block it here.
      const guard = await guardVoucherXml({ companyId: voucher.company_id, xml });
      if (!guard.ok) {
        const message = `${formatGuardMessage(guard)} (blocked before reaching Tally)`;
        console.warn(`⚠️ Voucher ${voucherId} blocked by XML master guard: ${message}`);
        await setStatusForIds(memberIds, "FAILED", message);
        return { voucherId, status: "failed", error: message };
      }
      if (guard.repairs.length) {
        console.log(`✏️ Voucher ${voucherId} master names repaired to Tally spelling`, guard.repairs);
      }
      xml = guard.xml;

      // Route to the correct user's connector. user_id is stored
      // directly on the voucher row (set in voucher.routes.js at
      // party-ledger-assign / confirm-push time) — no pairing-token
      // lookup or "most recent used token" guessing needed.
      if (!voucher.user_id) {
        throw new Error(`Voucher ${voucherId} has no user_id set — cannot route to a connector`);
      }

      // Staff/accountants have no connector of their own: their work runs on
      // the company admin's, and the connector only polls jobs saved under
      // its own user id. For everyone else this resolves to voucher.user_id.
      const owner = await resolveTallyOwner(voucher.company_id, voucher.user_id);

      const connectorJob = await createConnectorJob({
        userId: owner.ownerUserId,
        jobType: "voucher",
        requestXml: xml,
        payload: {
          voucher_id: voucherId,
          ...(isClub ? { voucher_ids: memberIds } : {}),
          company_id: voucher.company_id,
          voucher_type: voucher.voucher_type
        }
      });

      await pool.query(
        `UPDATE app_test.contra_vouchers
         SET status = 'PENDING_CONNECTOR', tally_response = NULL, duplicate_message = NULL, updated_at = NOW()
         WHERE id = ANY($1::int[])`,
        [memberIds]
      );

      console.log(`✅ Voucher connector job created: ${voucherId}`, {
        jobId: connectorJob.id,
        userId: voucher.user_id,
        connectorUserId: owner.ownerUserId
      });

      // This worker does not block waiting for the connector. The
      // connector app polls GET /api/connector/jobs, claims the job,
      // pushes the XML to the user's own local Tally, and reports back
      // via the connector result-callback route — that callback is
      // what should flip this voucher from PENDING_CONNECTOR to
      // SUCCESS/FAILED.
      return {
        voucherId,
        status: "pending_connector",
        connectorJobId: connectorJob.id
      };

    } catch (error) {
      if (isTemporaryVoucherError(error)) {
        await setStatusForIds(memberIds, "PENDING", error.message);
        throw error; // BullMQ retries per VOUCHER_JOB_OPTIONS
      }

      await setStatusForIds(memberIds, "FAILED", error.message);
      console.log(`💥 Voucher Failed: ${voucherId} — ${error.message}`);
      return { voucherId, status: "failed" };
    }
  },
  // Serializes connector-job creation so a bulk push doesn't hand the
  // same user's connector multiple voucher XMLs to race through at once.
  { connection, concurrency: 1 }
);

/*
====================================
WORKER EVENTS
====================================
*/

worker.on("completed", (job) => {
  console.log(`[VOUCHER] ✅ Job completed: ${job.id}`);
});

worker.on("failed", async (job, error) => {
  console.error(`[VOUCHER] ❌ Job failed: ${job?.id}`, error.message);

  if (!job) return;

  if (isTemporaryVoucherError(error)) {
    console.log(`⏳ Voucher ${job.data?.voucherId} stays PENDING — will retry per BullMQ attempts/backoff`);
    return;
  }

  const maximumAttempts = Number(job.opts.attempts || 1);
  if (job.attemptsMade < maximumAttempts) return;

  try {
    const { voucherId } = job.data;
    await pool.query(
      `UPDATE app_test.contra_vouchers
       SET status = 'FAILED', tally_response = $1, err_message = $1, updated_at = NOW()
       WHERE id = $2
          OR club_group_id = (SELECT club_group_id FROM app_test.contra_vouchers WHERE id = $2)`,
      [error.message, voucherId]
    );
  } catch (updateError) {
    console.error(`Voucher final failure update failed: ${job.id}`, updateError.message);
  }
});

worker.on("error", (error) => {
  console.error("[VOUCHER] ❌ Worker error:", error.message);
});

/*
====================================
STARTUP RECOVERY

====================================
*/

(async () => {
  try {
    await markStalePendingAsFailed();
    await enqueuePendingVoucherJobs();
  } catch (error) {
    console.error("Voucher startup recovery failed:", error.message);
  }
})();

console.log("✅ Push Voucher BullMQ Worker Started (routes via Connector)");

export default worker;