import pool from "../db/index.js";
import { DB_SCHEMA as S } from "../config/db.js";

/**
 * What a "member" role may open and change in one company, page by page.
 * Grants from every active role the person holds are combined.
 *
 * Returns Map(pageKey -> { viewAll, editAll, viewBranches, editBranches }):
 *   viewAll / editAll        a company-wide grant exists for that page
 *   viewBranches / editBranches  branch ids the page is granted for (branch-level roles)
 */
export const getMemberPageAccess = async (userId, companyId) => {
  const { rows } = await pool.query(
    `SELECT rp.page_key,
            bool_or(rp.can_view AND m.branch_id IS NULL) AS view_all,
            bool_or(rp.can_edit AND m.branch_id IS NULL) AS edit_all,
            COALESCE(array_agg(DISTINCT m.branch_id) FILTER (WHERE rp.can_view AND m.branch_id IS NOT NULL), '{}') AS view_branches,
            COALESCE(array_agg(DISTINCT m.branch_id) FILTER (WHERE rp.can_edit AND m.branch_id IS NOT NULL), '{}') AS edit_branches
     FROM ${S}.member_roles m
     JOIN ${S}.roles r ON r.id = m.role_id AND r.is_active
     JOIN ${S}.role_pages rp ON rp.role_id = r.id
     WHERE m.user_id = $1 AND m.company_id = $2 AND m.revoked_at IS NULL
     GROUP BY rp.page_key`,
    [userId, companyId]
  );
  return new Map(rows.map((r) => [r.page_key, {
    viewAll: r.view_all,
    editAll: r.edit_all,
    viewBranches: r.view_branches.map(Number),
    editBranches: r.edit_branches.map(Number),
  }]));
};

// True when the person belongs to at least one company and every membership is the "member" role.
export const isMemberOnly = async (userId) => {
  const { rows } = await pool.query(
    `SELECT count(*) > 0 AND bool_and(role = 'member') AS only_member
     FROM ${S}.company_members WHERE user_id = $1`,
    [userId]
  );
  return rows[0]?.only_member === true;
};

// The branch (of those given) whose Tally cash or UPI bank ledger is this ledger name, or null.
export const branchForCashLedger = async (companyId, ledgerName, branchIds) => {
  if (!ledgerName || !branchIds.length) return null;
  const { rows } = await pool.query(
    `SELECT id FROM ${S}.branches
     WHERE company_id = $1 AND id = ANY($2::int[]) AND $3 IN (tally_cash_ledger, tally_bank_ledger)
     LIMIT 1`,
    [companyId, branchIds, ledgerName]
  );
  return rows.length ? Number(rows[0].id) : null;
};

// The godown of this person's branch (all active branches if their role names none).
// Returns '' unless those branches agree on one godown, so stock never moves on a guess.
// A failed lookup also returns '': the godown is only a default, so it must not stop an upload.
export const godownForUser = async (companyId, userId) => {
  try {
    const { rows } = await pool.query(
      `WITH mine AS (
         SELECT DISTINCT branch_id FROM ${S}.member_roles
          WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL AND branch_id IS NOT NULL
       )
       SELECT DISTINCT COALESCE(TRIM(b.tally_godown), '') AS name
         FROM ${S}.branches b
        WHERE b.company_id = $1 AND b.is_active
          AND (NOT EXISTS (SELECT 1 FROM mine) OR b.id IN (SELECT branch_id FROM mine))`,
      [companyId, userId]
    );
    return rows.length === 1 ? rows[0].name : "";
  } catch (err) {
    console.log("BRANCH GODOWN ERROR:", err.message);
    return "";
  }
};

// The Tally godowns this person looks after: their branches', or every active branch's
// when their role names none.
export const branchGodownsFor = async (companyId, userId, db = pool) => {
  const { rows } = await db.query(
    `WITH mine AS (
       SELECT DISTINCT branch_id FROM ${S}.member_roles
        WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL AND branch_id IS NOT NULL
     )
     SELECT DISTINCT TRIM(b.tally_godown) AS name
       FROM ${S}.branches b
      WHERE b.company_id = $1 AND b.is_active AND COALESCE(TRIM(b.tally_godown), '') <> ''
        AND (NOT EXISTS (SELECT 1 FROM mine) OR b.id IN (SELECT branch_id FROM mine))
      ORDER BY 1`,
    [companyId, userId]
  );
  return rows.map((row) => row.name);
};

// The branch of one record in a branch-tagged table.
// Returns undefined when no such record exists in the company, null when it has no branch.
export const rowBranch = async (table, id, companyId) => {
  if (!["bookings", "receipts", "customers", "exchange_bike_stock", "vehicle_gate_passes"].includes(table)) {
    throw new Error(`rowBranch: table not allowed: ${table}`);
  }
  const { rows } = await pool.query(
    `SELECT branch_id FROM ${S}.${table} WHERE id = $1 AND company_id = $2`,
    [id, companyId]
  );
  if (!rows.length) return undefined;
  return rows[0].branch_id === null ? null : Number(rows[0].branch_id);
};
