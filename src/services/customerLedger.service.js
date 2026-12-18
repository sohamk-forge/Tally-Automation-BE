// Creates a customer's ledger in Tally when the customer is onboarded.
// The ledger goes under the branch's customer group (branches.tally_customer_group),
// with the customer's name, mobile and address. It uses the same push_ledger queue as
// the manual New Ledger screen, so the existing worker sends it to Tally.

import pool from "../db/index.js";
import { DB_SCHEMA } from "../config/db.js";
import { ledgerQueue } from "../queues/ledger.queue.js";

/**
 * @returns {Promise<{status: "queued"|"skipped", ledgerId?: number, reason?: string}>}
 */
export const queueCustomerLedger = async ({ companyId, userId, parentGroup, customer }) => {
  const ledgerName = String(customer.name || "").trim();
  if (!ledgerName) return { status: "skipped", reason: "Customer name is empty" };

  // Tally ledger names are unique per company, and a "Create" import of an existing name
  // would overwrite that ledger's group and address. So skip names already synced from
  // Tally (all_ledger_details) as well as names queued from the app (push_ledger).
  const { rows: [existing] } = await pool.query(
    `SELECT 1 FROM ${DB_SCHEMA}.push_ledger
      WHERE company_id = $1
        AND LOWER(TRIM(ledger_name)) = LOWER(TRIM($2))
        AND status IN ('pending', 'processing', 'success')
     UNION ALL
     SELECT 1 FROM ${DB_SCHEMA}.all_ledger_details
      WHERE company_id = $1 AND deleted_at IS NULL
        AND LOWER(TRIM(ledger_name)) = LOWER(TRIM($2))
     LIMIT 1`,
    [companyId, ledgerName]
  );
  if (existing) {
    return {
      status: "skipped",
      reason: `A ledger named "${ledgerName}" already exists or is queued in Tally`,
    };
  }

  const { rows: [company] } = await pool.query(
    `SELECT name FROM ${DB_SCHEMA}.companies WHERE id = $1`,
    [companyId]
  );

  const { rows: [inserted] } = await pool.query(
    `INSERT INTO ${DB_SCHEMA}.push_ledger
       (company_id, company_name, ledger_name, parent_name, opening_balance, bill_wise,
        address, pincode, state, country, contact_person, phone, mobile, email, website,
        pan, gstin, gst_registration_type, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 0, 'No', $5, '', '', 'India', '', '', $6, '', '', '', '', 'Consumer', 'pending', NOW(), NOW())
     RETURNING id`,
    [
      companyId,
      company?.name || "",
      ledgerName,
      parentGroup,
      customer.address || "",
      customer.mobile || "",
    ]
  );

  await ledgerQueue.add(
    "push-ledger",
    { ledgerId: inserted.id, userId, companyId },
    {
      attempts: 5,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    }
  );

  return { status: "queued", ledgerId: inserted.id };
};
