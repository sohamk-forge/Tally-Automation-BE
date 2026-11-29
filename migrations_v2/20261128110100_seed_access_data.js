/**
 * Starting data for roles / branches, so that existing users keep what they have today. Safe to re-run.
 *
 *   pages        the 11 keys in utils/pagePermissions.js + 6 Customers / Cashier pages
 *   roles        admin, accountant, staff for every company
 *   role_pages   admin: every page. accountant / staff: every old page except the dashboard, minus the
 *                pages switched off in company_role_permissions. The 6 new pages: admin only.
 *   member_roles copied from company_members (company-wide, no branch)
 *   connector    the admin's latest live connector of each company is marked primary
 *
 * Companies created later get none of this: the application has to create their default roles.
 */

const SCHEMA = "app_test";

// [key, name, module, branch_scoped, it_grantable]
// it_grantable: may the company IT team give this page to a role? No for the Owner dashboard and Settings.
const OLD_PAGES = [
  ["dashboard", "Dashboard", "reports", false, false],
  ["challans", "Challans", "accounting", false, true],
  ["invoices", "Purchase invoices", "accounting", false, true],
  ["sales_invoices", "Sales invoices", "accounting", false, true],
  ["po", "Purchase orders", "accounting", false, true],
  ["ledgers", "Ledgers", "accounting", false, true],
  ["banking", "Banking", "accounting", false, true],
  ["gst_recon", "GST filing", "accounting", false, true],
  ["inventory", "Inventory", "accounting", false, true],
  ["quotation", "Quotation", "accounting", false, true],
  ["sync", "Settings", "workspace", false, false],
];
const NEW_PAGES = [
  ["customer_onboarding", "Customer onboarding", "onboarding", true, true],
  ["delivery_tracker", "Delivery tracker", "onboarding", true, true],
  ["sales_dashboard", "Sales dashboard", "sales", true, true],
  ["cash_receipt", "Cash received", "cashier", true, true],
  ["upi_payment", "UPI payment", "cashier", true, true],
  ["daybook", "Daybook", "cashier", true, true],
];
const PAGES = [...OLD_PAGES, ...NEW_PAGES];

// [key, name, managed_by]
const SYSTEM_ROLES = [
  ["admin", "Admin", "platform"],
  ["accountant", "Accountant", "company"],
  ["staff", "Staff", "company"],
];
const SYSTEM_KEYS = SYSTEM_ROLES.map(([key]) => key);

export async function up(knex) {
  const table = (name) => knex(name).withSchema(SCHEMA);

  await table("pages")
    .insert(PAGES.map(([key, name, module, branch_scoped, it_grantable]) => ({ key, name, module, branch_scoped, it_grantable })))
    .onConflict("key")
    .ignore();

  for (const [key, name, managedBy] of SYSTEM_ROLES) {
    await knex.raw(
      `
      INSERT INTO ${SCHEMA}.roles (company_id, key, name, scope, managed_by, is_system)
      SELECT c.id, ?, ?, 'company', ?, true FROM ${SCHEMA}.companies c
      ON CONFLICT (company_id, key) DO NOTHING
      `,
      [key, name, managedBy]
    );
  }

  // admin: everything
  await knex.raw(`
    INSERT INTO ${SCHEMA}.role_pages (role_id, page_key, can_view, can_edit, can_push)
    SELECT r.id, p.key, true, true, true
    FROM ${SCHEMA}.roles r CROSS JOIN ${SCHEMA}.pages p
    WHERE r.is_system AND r.key = 'admin'
    ON CONFLICT (role_id, page_key) DO NOTHING
  `);

  // accountant / staff: today's behaviour (on unless switched off; the dashboard is admin only)
  const editable = OLD_PAGES.map(([key]) => key).filter((key) => key !== "dashboard");
  await knex.raw(
    `
    INSERT INTO ${SCHEMA}.role_pages (role_id, page_key, can_view, can_edit, can_push)
    SELECT r.id, p.key, true, true, true
    FROM ${SCHEMA}.roles r
    JOIN ${SCHEMA}.pages p ON p.key = ANY (?)
    WHERE r.is_system AND r.key IN ('accountant', 'staff')
      AND NOT EXISTS (
        SELECT 1 FROM ${SCHEMA}.company_role_permissions o
        WHERE o.company_id = r.company_id AND o.role = r.key AND o.page_key = p.key AND o.enabled = false
      )
    ON CONFLICT (role_id, page_key) DO NOTHING
    `,
    [editable]
  );

  await knex.raw(`
    INSERT INTO ${SCHEMA}.member_roles (company_id, user_id, role_id, branch_id, granted_by, granted_at)
    SELECT cm.company_id, cm.user_id, r.id, NULL, cm.invited_by_user_id, cm.created_at
    FROM ${SCHEMA}.company_members cm
    JOIN ${SCHEMA}.roles r ON r.company_id = cm.company_id AND r.key = cm.role AND r.is_system
    WHERE NOT EXISTS (
      SELECT 1 FROM ${SCHEMA}.member_roles m
      WHERE m.user_id = cm.user_id AND m.role_id = r.id AND m.branch_id IS NULL AND m.revoked_at IS NULL
    )
  `);

  await knex.raw(`
    UPDATE ${SCHEMA}.connector_api_keys k SET is_company_primary = true
    FROM (
      SELECT DISTINCT ON (k2.company_id) k2.id
      FROM ${SCHEMA}.connector_api_keys k2
      JOIN ${SCHEMA}.company_members cm
        ON cm.company_id = k2.company_id AND cm.user_id = k2.user_id AND cm.role = 'admin'
      WHERE k2.revoked_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${SCHEMA}.connector_api_keys p
          WHERE p.company_id = k2.company_id AND p.is_company_primary AND p.revoked_at IS NULL
        )
      ORDER BY k2.company_id, k2.last_seen_at DESC NULLS LAST, k2.id DESC
    ) pick
    WHERE k.id = pick.id
  `);
}

// Removes the system roles with their assignments, and the pages nothing else uses. Custom roles stay.
export async function down(knex) {
  await knex.raw(`UPDATE ${SCHEMA}.connector_api_keys SET is_company_primary = false WHERE is_company_primary`);

  const systemRoles = `SELECT id FROM ${SCHEMA}.roles WHERE is_system AND key = ANY (?)`;
  await knex.raw(`DELETE FROM ${SCHEMA}.invite_roles WHERE role_id IN (${systemRoles})`, [SYSTEM_KEYS]);
  await knex.raw(`DELETE FROM ${SCHEMA}.member_roles WHERE role_id IN (${systemRoles})`, [SYSTEM_KEYS]);
  await knex.raw(`DELETE FROM ${SCHEMA}.roles WHERE is_system AND key = ANY (?)`, [SYSTEM_KEYS]); // role_pages cascade

  await knex.raw(
    `
    DELETE FROM ${SCHEMA}.pages p
    WHERE p.key = ANY (?)
      AND NOT EXISTS (SELECT 1 FROM ${SCHEMA}.role_pages rp WHERE rp.page_key = p.key)
      AND NOT EXISTS (SELECT 1 FROM ${SCHEMA}.branch_pages bp WHERE bp.page_key = p.key)
    `,
    [PAGES.map(([key]) => key)]
  );
}
