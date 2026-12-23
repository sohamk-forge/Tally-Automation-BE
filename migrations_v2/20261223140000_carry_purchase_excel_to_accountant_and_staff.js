/**
 * Purchase Excel is now a page in the Team & Access matrix for Accountant and Staff, on by default like the others.
 * Until now they could use its data only through Purchase invoices or PO validation, so where an admin had switched
 * off BOTH for a role, switch Purchase Excel off for that role too; nobody gains access they did not have.
 * (Exchanges needs no carry-over: those roles never had a working path to its data, so it simply starts on.)
 * Safe to run again.
 */

const SCHEMA = "app_test";

export async function up(knex) {
    await knex.raw(`
        INSERT INTO ${SCHEMA}.company_role_permissions (company_id, role, page_key, enabled)
        SELECT a.company_id, a.role, 'purchase_excel', false
        FROM ${SCHEMA}.company_role_permissions a
        JOIN ${SCHEMA}.company_role_permissions b
          ON b.company_id = a.company_id AND b.role = a.role
        WHERE a.page_key = 'invoices' AND a.enabled = false
          AND b.page_key = 'po'       AND b.enabled = false
        ON CONFLICT (company_id, role, page_key) DO NOTHING
    `);
}

export async function down(knex) {
    await knex.raw(`DELETE FROM ${SCHEMA}.company_role_permissions WHERE page_key IN ('purchase_excel', 'exchanges')`);
}
