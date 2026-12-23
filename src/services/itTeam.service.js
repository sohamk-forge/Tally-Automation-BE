/**
 * IT Team: manages a company's users, branches and roles. It sees no business data
 * beyond the Tally group, ledger and godown names it assigns to branches.
 *
 * An invite sent from here carries a company_id and role 'member' (that is how it is told apart from the older
 * Team & Access invite). There is no separate approval step: the invite is accepted once the person has set a
 * password through the emailed link (see accountSetup.service.js).
 *
 * IT never gets a connector_pairing_tokens row, because that row is what opens a company's business data.
 */
import crypto from "crypto";
import pool from "../db/index.js";
import { DB_SCHEMA as S } from "../config/db.js";

export class ItError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const IT_INVITE = "company_id IS NOT NULL AND role = 'member'";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const inTransaction = async (work) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

const positiveId = (value, label) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new ItError(400, `Invalid ${label}`);
  return id;
};

const required = (value, label) => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new ItError(400, `${label} is required`);
  return text;
};

/* ---------- who is IT ---------- */

export const getItCompanies = async (userId) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name
     FROM ${S}.company_members cm
     JOIN ${S}.companies c ON c.id = cm.company_id
     WHERE cm.user_id = $1 AND cm.is_it_team
     ORDER BY c.name`,
    [userId]
  );
  return rows;
};

export const isItMember = async (userId, companyId) => {
  const { rows } = await pool.query(
    `SELECT 1 FROM ${S}.company_members WHERE user_id = $1 AND company_id = $2 AND is_it_team`,
    [userId, companyId]
  );
  return rows.length > 0;
};

// Anyone who belongs to the company: a member of any kind, or someone with access through the connector.
export const isCompanyUser = async (userId, companyId) => {
  const { rows } = await pool.query(
    `SELECT 1 FROM ${S}.company_members WHERE user_id = $1 AND company_id = $2
     UNION ALL
     SELECT 1 FROM ${S}.connector_pairing_tokens WHERE user_id = $1 AND company_id = $2 AND is_used
     LIMIT 1`,
    [userId, companyId]
  );
  return rows.length > 0;
};

/* ---------- company setup (done by us) ---------- */

// The same starting roles existing companies got from the seed migration.
const createDefaultRoles = async (db, companyId) => {
  await db.query(
    `INSERT INTO ${S}.roles (company_id, key, name, scope, managed_by, is_system)
     VALUES ($1, 'admin', 'Admin', 'company', 'platform', true),
            ($1, 'accountant', 'Accountant', 'company', 'company', true),
            ($1, 'staff', 'Staff', 'company', 'company', true)
     ON CONFLICT (company_id, key) DO NOTHING`,
    [companyId]
  );
  await db.query(
    `INSERT INTO ${S}.role_pages (role_id, page_key, can_view, can_edit, can_push)
     SELECT r.id, p.key, true, true, true
     FROM ${S}.roles r
     JOIN ${S}.pages p ON r.key = 'admin'
       OR p.key IN ('challans','invoices','sales_invoices','po','ledgers','banking','gst_recon','inventory','quotation','sync')
     WHERE r.company_id = $1 AND r.is_system
     ON CONFLICT (role_id, page_key) DO NOTHING`,
    [companyId]
  );
};

/** An existing company by its id, or a new one by name. Either way it has the default roles. */
export const setupCompany = ({ companyId, name }) =>
  inTransaction(async (db) => {
    const found = companyId
      ? await db.query(
          `SELECT id, name FROM ${S}.companies
           WHERE id = $1 AND archived_at IS NULL AND merged_into_company_id IS NULL`,
          [positiveId(companyId, "company id")]
        )
      : await db.query(`INSERT INTO ${S}.companies (name) VALUES ($1) RETURNING id, name`,
          [required(name, "Company name")]);
    const company = found.rows[0];
    if (!company) throw new ItError(404, "Company not found");

    await createDefaultRoles(db, company.id);
    return company;
  });

/**
 * Our invite page: take or create the company, then invite its IT person.
 * Everything is checked first, so a refused invite does not leave a new company behind.
 */
export const inviteItTeam = async ({ companyId, name, email }) => {
  const address = required(email, "Email").toLowerCase();
  if (!EMAIL.test(address)) throw new ItError(400, "Enter a valid email address");
  const id = companyId ? positiveId(companyId, "company id") : null;

  const member = await pool.query(
    `SELECT 1 FROM ${S}.users u JOIN ${S}.company_members cm ON cm.user_id = u.id WHERE lower(u.email) = $1 LIMIT 1`,
    [address]
  );
  if (member.rows.length) throw new ItError(409, "This email already has access to a company");
  const elsewhere = await pool.query(
    `SELECT 1 FROM ${S}.invites
     WHERE lower(email) = $1 AND status = 'invited' AND ${IT_INVITE} AND company_id IS DISTINCT FROM $2`,
    [address, id]
  );
  if (elsewhere.rows.length) throw new ItError(409, "This email has a pending invite from another company");

  if (!id) {
    const sameName = await pool.query(
      `SELECT 1 FROM ${S}.companies
       WHERE lower(trim(name)) = lower($1) AND archived_at IS NULL AND merged_into_company_id IS NULL`,
      [required(name, "Company name")]
    );
    if (sameName.rows.length) {
      throw new ItError(409, "A company with this name already exists. Choose it under Existing company.");
    }
  }

  const company = await setupCompany({ companyId: id, name });
  const invite = await createItInvite({ companyId: company.id, email: address, isItTeam: true });
  return { company, invite };
};

export const listCompaniesForPlatform = async () => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.financial_year_start,
            COALESCE((SELECT json_agg(u.email ORDER BY u.email)
                      FROM ${S}.company_members cm JOIN ${S}.users u ON u.id = cm.user_id
                      WHERE cm.company_id = c.id AND cm.is_it_team), '[]'::json) AS it_people,
            COALESCE((SELECT json_agg(json_build_object('id', i.id, 'email', i.email) ORDER BY i.created_at DESC)
                      FROM ${S}.invites i
                      WHERE i.company_id = c.id AND i.is_it_team AND i.status = 'invited'), '[]'::json) AS pending
     FROM ${S}.companies c
     WHERE c.archived_at IS NULL AND c.merged_into_company_id IS NULL
     ORDER BY lower(c.name), c.id`
  );
  return rows;
};

/* ---------- invites ---------- */

// IT may only hand out roles the company manages (never platform ones such as Admin / Owner).
const checkAssignments = async (db, companyId, assignments) => {
  if (!Array.isArray(assignments)) throw new ItError(400, "assignments must be a list");
  const checked = new Map();
  for (const item of assignments) {
    const roleId = positiveId(item?.role_id, "role");
    const { rows } = await db.query(
      `SELECT name, scope FROM ${S}.roles
       WHERE id = $1 AND company_id = $2 AND is_active AND managed_by = 'company'`,
      [roleId, companyId]
    );
    const role = rows[0];
    if (!role) throw new ItError(400, "That role can't be given by the IT Team");

    let branchId = null;
    if (role.scope === "branch") {
      if (!item.branch_id) throw new ItError(400, `Choose a branch for ${role.name}`);
      branchId = positiveId(item.branch_id, "branch");
      const branch = await db.query(
        `SELECT 1 FROM ${S}.branches WHERE id = $1 AND company_id = $2 AND is_active`,
        [branchId, companyId]
      );
      if (!branch.rows.length) throw new ItError(400, "That branch is not available");
    }
    checked.set(`${roleId}:${branchId}`, { roleId, branchId });
  }
  return [...checked.values()];
};

/**
 * Creates an invite (inviting the same email again replaces the old one, which is how a link is resent).
 * invitedBy is null when we send it ourselves.
 */
export const createItInvite = ({ companyId, email, isItTeam = false, assignments = [], invitedBy = null }) =>
  inTransaction(async (db) => {
    const address = required(email, "Email").toLowerCase();
    if (!EMAIL.test(address)) throw new ItError(400, "Enter a valid email address");
    if (invitedBy === null && !isItTeam) throw new ItError(400, "Employees are invited by their IT Team");

    // One invite at a time per company, so two clicks cannot create two live invites.
    await db.query(`SELECT 1 FROM ${S}.companies WHERE id = $1 FOR UPDATE`, [companyId]);

    const member = await db.query(
      `SELECT 1 FROM ${S}.users u JOIN ${S}.company_members cm ON cm.user_id = u.id WHERE lower(u.email) = $1 LIMIT 1`,
      [address]
    );
    if (member.rows.length) throw new ItError(409, "This email already has access to a company");

    const elsewhere = await db.query(
      `SELECT 1 FROM ${S}.invites WHERE lower(email) = $1 AND status = 'invited' AND ${IT_INVITE} AND company_id <> $2`,
      [address, companyId]
    );
    if (elsewhere.rows.length) throw new ItError(409, "This email has a pending invite from another company");

    const roles = isItTeam ? [] : await checkAssignments(db, companyId, assignments);
    if (!isItTeam && !roles.length) throw new ItError(400, "Choose at least one role");

    await db.query(
      `UPDATE ${S}.invites SET status = 'revoked', updated_at = now()
       WHERE lower(email) = $1 AND company_id = $2 AND role = 'member' AND status = 'invited'`,
      [address, companyId]
    );
    const { rows } = await db.query(
      `INSERT INTO ${S}.invites (email, company_id, role, is_it_team, invited_by_user_id, status)
       VALUES ($1, $2, 'member', $3, $4, 'invited')
       RETURNING id, email, is_it_team, status, created_at`,
      [address, companyId, isItTeam, invitedBy]
    );
    for (const { roleId, branchId } of roles) {
      await db.query(
        `INSERT INTO ${S}.invite_roles (invite_id, company_id, role_id, branch_id) VALUES ($1, $2, $3, $4)`,
        [rows[0].id, companyId, roleId, branchId]
      );
    }
    return rows[0];
  });

/**
 * Turns a person's pending IT Team invite into access. Call only after they have shown they own the inbox
 * (an emailed link) and have a password.
 */
export const acceptItInvite = (supertokensUserId, email) =>
  inTransaction(async (db) => {
    const address = String(email || "").trim().toLowerCase();
    const user = await db.query(`SELECT id FROM ${S}.users WHERE lower(email) = $1 LIMIT 1`, [address]);
    const userId = user.rows[0]?.id;
    if (!userId) return null;

    const pending = await db.query(
      `SELECT id, company_id, is_it_team, invited_by_user_id FROM ${S}.invites
       WHERE lower(email) = $1 AND status = 'invited' AND ${IT_INVITE}
       ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`,
      [address]
    );
    const invite = pending.rows[0];
    if (!invite) return null;

    const added = await db.query(
      `INSERT INTO ${S}.company_members (user_id, company_id, role, is_it_team, invited_by_user_id)
       SELECT $1, $2, 'member', $3, $4
       WHERE NOT EXISTS (SELECT 1 FROM ${S}.company_members WHERE user_id = $1)
       RETURNING id`,
      [userId, invite.company_id, invite.is_it_team, invite.invited_by_user_id]
    );
    // Got access some other way while this invite was waiting: never mix the two.
    const status = added.rows.length ? "approved" : "revoked";

    if (added.rows.length && !invite.is_it_team) {
      await db.query(
        `INSERT INTO ${S}.member_roles (company_id, user_id, role_id, branch_id, granted_by)
         SELECT company_id, $2, role_id, branch_id, $3 FROM ${S}.invite_roles WHERE invite_id = $1
         ON CONFLICT DO NOTHING`,
        [invite.id, userId, invite.invited_by_user_id]
      );
      // Business users need this row to open the company's data (see companyAccess.middleware.js).
      await db.query(
        `INSERT INTO ${S}.connector_pairing_tokens (id, user_id, company_id, token, expires_at, is_used, invite_id)
         VALUES (gen_random_uuid(), $1, $2, $3, now() + interval '10 years', TRUE, $4)`,
        [userId, invite.company_id, `INVITE-${crypto.randomBytes(8).toString("hex").toUpperCase()}`, invite.id]
      );
    }

    await db.query(
      `UPDATE ${S}.invites SET status = $2, invitee_user_id = $3, supertokens_user_id = $4, updated_at = now()
       WHERE id = $1`,
      [invite.id, status, userId, supertokensUserId]
    );
    return { inviteId: invite.id, status };
  });

export const cancelInvite = async (companyId, inviteId) => {
  const { rowCount } = await pool.query(
    `UPDATE ${S}.invites SET status = 'revoked', updated_at = now()
     WHERE id = $1 AND company_id = $2 AND role = 'member' AND status = 'invited'`,
    [positiveId(inviteId, "invite"), companyId]
  );
  if (!rowCount) throw new ItError(404, "No pending invite found");
};

/* ---------- people ---------- */

const ROLE_LIST = (from, where) => `
  COALESCE((
    SELECT json_agg(json_build_object('role_id', r.id, 'role_name', r.name, 'branch_id', b.id, 'branch_name', b.name)
                    ORDER BY r.name, b.name)
    FROM ${from} x
    JOIN ${S}.roles r ON r.id = x.role_id
    LEFT JOIN ${S}.branches b ON b.id = x.branch_id
    WHERE ${where}
  ), '[]'::json) AS roles`;

export const listPeople = async (companyId) => {
  // manageable = false: people set up before the IT Team existed, or holding a role only we give.
  const people = await pool.query(
    `SELECT u.id AS user_id, u.email, u.first_name, u.last_name, cm.is_it_team, cm.role AS legacy_role,
            (cm.role = 'member' AND NOT EXISTS (
               SELECT 1 FROM ${S}.member_roles m JOIN ${S}.roles pr ON pr.id = m.role_id
               WHERE m.user_id = u.id AND m.company_id = cm.company_id AND m.revoked_at IS NULL
                 AND pr.managed_by = 'platform')) AS manageable,
            ${ROLE_LIST(`${S}.member_roles`, "x.user_id = u.id AND x.company_id = cm.company_id AND x.revoked_at IS NULL")}
     FROM ${S}.company_members cm
     JOIN ${S}.users u ON u.id = cm.user_id
     WHERE cm.company_id = $1
     ORDER BY cm.is_it_team DESC, u.email`,
    [companyId]
  );
  const invites = await pool.query(
    `SELECT i.id, i.email, i.is_it_team, i.created_at,
            ${ROLE_LIST(`${S}.invite_roles`, "x.invite_id = i.id")}
     FROM ${S}.invites i
     WHERE i.company_id = $1 AND i.role = 'member' AND i.status = 'invited'
     ORDER BY i.created_at DESC`,
    [companyId]
  );
  return { people: people.rows, invites: invites.rows };
};

const manageableMember = async (db, companyId, userId) => {
  const { rows } = await db.query(
    `SELECT cm.role, cm.is_it_team,
            EXISTS (SELECT 1 FROM ${S}.member_roles m JOIN ${S}.roles r ON r.id = m.role_id
                    WHERE m.user_id = cm.user_id AND m.company_id = cm.company_id AND m.revoked_at IS NULL
                      AND r.managed_by = 'platform') AS has_platform_role
     FROM ${S}.company_members cm WHERE cm.company_id = $1 AND cm.user_id = $2 FOR UPDATE`,
    [companyId, userId]
  );
  const member = rows[0];
  if (!member) throw new ItError(404, "That person is not in this company");
  if (member.role !== "member" || member.has_platform_role) {
    throw new ItError(403, "This person's access is not managed by the IT Team");
  }
  return member;
};

export const setPersonRoles = ({ companyId, userId, assignments, grantedBy }) =>
  inTransaction(async (db) => {
    const id = positiveId(userId, "person");
    const member = await manageableMember(db, companyId, id);
    if (member.is_it_team) throw new ItError(409, "IT Team people can't hold business roles");
    const roles = await checkAssignments(db, companyId, assignments);

    await db.query(
      `UPDATE ${S}.member_roles SET revoked_at = now() WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [companyId, id]
    );
    for (const { roleId, branchId } of roles) {
      await db.query(
        `INSERT INTO ${S}.member_roles (company_id, user_id, role_id, branch_id, granted_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [companyId, id, roleId, branchId, grantedBy]
      );
    }
  });

export const removePerson = ({ companyId, userId }) =>
  inTransaction(async (db) => {
    const id = positiveId(userId, "person");
    // Lock the company's IT rows first, so two IT people cannot remove each other at the same moment.
    const itRows = await db.query(
      `SELECT user_id FROM ${S}.company_members WHERE company_id = $1 AND is_it_team ORDER BY user_id FOR UPDATE`,
      [companyId]
    );
    const member = await manageableMember(db, companyId, id);
    if (member.is_it_team && itRows.rows.length <= 1) {
      throw new ItError(409, "Add another IT person before removing the last one");
    }

    const args = [companyId, id];
    await db.query(
      `UPDATE ${S}.member_roles SET revoked_at = now() WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      args
    );
    await db.query(`DELETE FROM ${S}.company_members WHERE company_id = $1 AND user_id = $2`, args);
    await db.query(`DELETE FROM ${S}.connector_pairing_tokens WHERE company_id = $1 AND user_id = $2`, args);
    await db.query(
      `UPDATE ${S}.connector_api_keys SET revoked_at = now()
       WHERE company_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      args
    );
    await db.query(
      `UPDATE ${S}.invites SET status = 'revoked', updated_at = now()
       WHERE company_id = $1 AND invitee_user_id = $2 AND role = 'member'`,
      args
    );
  });

// Pages a 'member' business user can see: everything any of their roles allows.
export const getMemberPages = async (userId, companyId) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT rp.page_key
     FROM ${S}.member_roles m
     JOIN ${S}.roles r ON r.id = m.role_id AND r.is_active
     JOIN ${S}.role_pages rp ON rp.role_id = r.id AND rp.can_view
     WHERE m.user_id = $1 AND m.company_id = $2 AND m.revoked_at IS NULL`,
    [userId, companyId]
  );
  return rows.map((r) => r.page_key);
};

// The subset of those pages they may also change. The screen uses it to show a view-only page as read-only;
// the server refuses the change itself either way (config/pageRules.js).
export const getMemberEditPages = async (userId, companyId) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT rp.page_key
     FROM ${S}.member_roles m
     JOIN ${S}.roles r ON r.id = m.role_id AND r.is_active
     JOIN ${S}.role_pages rp ON rp.role_id = r.id AND rp.can_view AND rp.can_edit
     WHERE m.user_id = $1 AND m.company_id = $2 AND m.revoked_at IS NULL`,
    [userId, companyId]
  );
  return rows.map((r) => r.page_key);
};

/* ---------- branches ---------- */

const duplicate = (err, message) => (err.code === "23505" ? new ItError(409, message) : err);

// The names Tally posts with. Each is optional; an empty string means "not set".
const TALLY_FIELDS = ["tally_customer_group", "tally_cash_ledger", "tally_bank_ledger", "tally_godown"];

const tallyNames = (tally) => {
  const out = {};
  for (const key of TALLY_FIELDS) {
    const text = typeof tally?.[key] === "string" ? tally[key].trim() : "";
    out[key] = text || null;
  }
  return out;
};

export const listBranches = async (companyId) => {
  const { rows } = await pool.query(
    `SELECT id, code, name, is_active, ${TALLY_FIELDS.join(", ")}
       FROM ${S}.branches WHERE company_id = $1 ORDER BY name`,
    [companyId]
  );
  return rows;
};

// What the branch dialog picks from: names only, as synced from Tally. No balances or vouchers.
export const getTallyOptions = async (companyId) => {
  const names = async (sql) => (await pool.query(sql, [companyId])).rows.map((r) => r.name);
  const [customer_groups, cash_ledgers, bank_ledgers, godowns] = await Promise.all([
    names(`SELECT DISTINCT group_name AS name FROM ${S}.parent_groups
            WHERE company_id = $1 AND TRIM(group_name) <> '' ORDER BY 1`),
    names(`SELECT DISTINCT ledger_name AS name FROM ${S}.all_ledger_details
            WHERE company_id = $1 AND deleted_at IS NULL AND parent_group ILIKE '%cash%' ORDER BY 1`),
    names(`SELECT DISTINCT ledger_name AS name FROM ${S}.all_ledger_details
            WHERE company_id = $1 AND deleted_at IS NULL
              AND (LOWER(TRIM(parent_group)) IN ('bank accounts', 'bank od a/c', 'bank occ a/c')
                OR LOWER(TRIM(primary_group)) IN ('bank accounts', 'bank od a/c', 'bank occ a/c'))
            ORDER BY 1`),
    names(`SELECT DISTINCT godown_name AS name FROM ${S}.godown_details
            WHERE company_id = $1 AND TRIM(godown_name) <> '' ORDER BY 1`),
  ]);
  return { customer_groups, cash_ledgers, bank_ledgers, godowns };
};

export const createBranch = async ({ companyId, code, name, tally, createdBy }) => {
  const t = tallyNames(tally);
  try {
    const { rows } = await pool.query(
      `INSERT INTO ${S}.branches
         (company_id, code, name, created_by, tally_customer_group, tally_cash_ledger, tally_bank_ledger, tally_godown)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, code, name, is_active, ${TALLY_FIELDS.join(", ")}`,
      [
        companyId,
        required(code, "Branch code").toUpperCase(),
        required(name, "Branch name"),
        createdBy,
        t.tally_customer_group,
        t.tally_cash_ledger,
        t.tally_bank_ledger,
        t.tally_godown,
      ]
    );
    return rows[0];
  } catch (err) {
    throw duplicate(err, "A branch with this code or name already exists");
  }
};

// The code stays as created: numbers already issued carry it.
// `tally` is applied only when sent; a missing key leaves the stored names alone.
export const updateBranch = async ({ companyId, branchId, name, isActive, tally }) => {
  const hasTally = tally !== undefined;
  const t = tallyNames(tally);
  try {
    const { rows } = await pool.query(
      `UPDATE ${S}.branches SET
         name = COALESCE($3, name),
         is_active = COALESCE($4, is_active),
         tally_customer_group = CASE WHEN $5 THEN $6 ELSE tally_customer_group END,
         tally_cash_ledger    = CASE WHEN $5 THEN $7 ELSE tally_cash_ledger END,
         tally_bank_ledger    = CASE WHEN $5 THEN $8 ELSE tally_bank_ledger END,
         tally_godown         = CASE WHEN $5 THEN $9 ELSE tally_godown END,
         updated_at = now()
       WHERE id = $1 AND company_id = $2
       RETURNING id, code, name, is_active, ${TALLY_FIELDS.join(", ")}`,
      [
        positiveId(branchId, "branch"),
        companyId,
        name === undefined ? null : required(name, "Branch name"),
        typeof isActive === "boolean" ? isActive : null,
        hasTally,
        t.tally_customer_group,
        t.tally_cash_ledger,
        t.tally_bank_ledger,
        t.tally_godown,
      ]
    );
    if (!rows.length) throw new ItError(404, "Branch not found");
    return rows[0];
  } catch (err) {
    throw duplicate(err, "A branch with this name already exists");
  }
};

/* ---------- roles ---------- */

export const listRoles = async (companyId) => {
  const roles = await pool.query(
    `SELECT r.id, r.name, r.scope, r.is_system, r.is_active,
            (r.managed_by = 'company') AS assignable,
            (r.managed_by = 'company' AND NOT r.is_system) AS editable,
            COALESCE((SELECT json_agg(json_build_object('key', p.key, 'name', p.name, 'can_edit', rp.can_edit) ORDER BY p.name)
                      FROM ${S}.role_pages rp JOIN ${S}.pages p ON p.key = rp.page_key
                      WHERE rp.role_id = r.id AND rp.can_view), '[]'::json) AS pages
     FROM ${S}.roles r WHERE r.company_id = $1
     ORDER BY r.is_system DESC, r.name`,
    [companyId]
  );
  const pages = await pool.query(
    `SELECT key, name, module, branch_scoped FROM ${S}.pages WHERE it_grantable ORDER BY module, name`
  );
  return { roles: roles.rows, pages: pages.rows };
};

/** Creates a company role, or updates one when roleId is given. The scope is fixed at creation. */
export const saveRole = ({ companyId, roleId, name, scope, pages }) =>
  inTransaction(async (db) => {
    const roleName = required(name, "Role name");
    if (!Array.isArray(pages) || !pages.length) throw new ItError(400, "Choose at least one page");
    const wanted = new Map(pages.map((p) => [String(p?.key), p?.can_edit === true]));
    const allowed = await db.query(`SELECT key FROM ${S}.pages WHERE it_grantable AND key = ANY($1)`, [[...wanted.keys()]]);
    if (allowed.rows.length !== wanted.size) throw new ItError(400, "One of these pages can't be given by the IT Team");

    // Serialises saves per company, so the name check below holds.
    await db.query(`SELECT 1 FROM ${S}.companies WHERE id = $1 FOR UPDATE`, [companyId]);
    const id = roleId === undefined ? null : positiveId(roleId, "role");
    const clash = await db.query(
      `SELECT 1 FROM ${S}.roles WHERE company_id = $1 AND lower(name) = lower($2) AND id IS DISTINCT FROM $3`,
      [companyId, roleName, id]
    );
    if (clash.rows.length) throw new ItError(409, "A role with this name already exists");

    let savedId = id;
    if (id === null) {
      if (scope !== "company" && scope !== "branch") throw new ItError(400, "scope must be 'company' or 'branch'");
      const inserted = await db.query(
        `INSERT INTO ${S}.roles (company_id, key, name, scope, managed_by, is_system)
         VALUES ($1, $2, $3, $4, 'company', false) RETURNING id`,
        [companyId, `custom_${crypto.randomBytes(6).toString("hex")}`, roleName, scope]
      );
      savedId = inserted.rows[0].id;
    } else {
      const updated = await db.query(
        `UPDATE ${S}.roles SET name = $3
         WHERE id = $1 AND company_id = $2 AND managed_by = 'company' AND NOT is_system`,
        [id, companyId, roleName]
      );
      if (!updated.rowCount) throw new ItError(403, "This role can't be changed by the IT Team");
      await db.query(`DELETE FROM ${S}.role_pages WHERE role_id = $1`, [id]);
    }

    for (const [key, canEdit] of wanted) {
      await db.query(
        `INSERT INTO ${S}.role_pages (role_id, page_key, can_view, can_edit, can_push) VALUES ($1, $2, true, $3, $3)`,
        [savedId, key, canEdit]
      );
    }
    return { id: savedId };
  });
