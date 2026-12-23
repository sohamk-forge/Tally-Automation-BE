/**
 * Purchase Excel and Exchanges become pages a role can be given (or not), like Banking or Challans.
 * Until now neither had a permission, so every signed-in user saw them.
 *
 * To keep what people can do today, each role gets the new page with the same view / edit rights it already
 * has on the pages that opened these screens' data:
 *   purchase_excel  from Purchase invoices and Purchase orders
 *   exchanges       from Delivery tracker and Customer onboarding (edit: Delivery tracker only)
 * Safe to run again.
 */

const SCHEMA = "app_test";

export async function up(knex) {
    await knex.raw(`
        INSERT INTO ${SCHEMA}.pages (key, name, module, branch_scoped, it_grantable) VALUES
            ('purchase_excel', 'Purchase Excel', 'accounting', false, true),
            ('exchanges', 'Exchanges', 'onboarding', true, true)
        ON CONFLICT (key) DO NOTHING
    `);

    await knex.raw(`
        INSERT INTO ${SCHEMA}.role_pages (role_id, page_key, can_view, can_edit, can_push)
        SELECT rp.role_id, 'purchase_excel', bool_or(rp.can_view), bool_or(rp.can_edit), bool_or(rp.can_push)
        FROM ${SCHEMA}.role_pages rp
        WHERE rp.page_key IN ('invoices', 'po')
        GROUP BY rp.role_id
        ON CONFLICT (role_id, page_key) DO NOTHING
    `);

    await knex.raw(`
        INSERT INTO ${SCHEMA}.role_pages (role_id, page_key, can_view, can_edit, can_push)
        SELECT rp.role_id, 'exchanges',
               bool_or(rp.can_view),
               COALESCE(bool_or(rp.can_edit) FILTER (WHERE rp.page_key = 'delivery_tracker'), false),
               COALESCE(bool_or(rp.can_push) FILTER (WHERE rp.page_key = 'delivery_tracker'), false)
        FROM ${SCHEMA}.role_pages rp
        WHERE rp.page_key IN ('delivery_tracker', 'customer_onboarding')
        GROUP BY rp.role_id
        ON CONFLICT (role_id, page_key) DO NOTHING
    `);
}

export async function down(knex) {
    await knex.raw(`DELETE FROM ${SCHEMA}.role_pages WHERE page_key IN ('purchase_excel', 'exchanges')`);
    await knex.raw(`DELETE FROM ${SCHEMA}.pages WHERE key IN ('purchase_excel', 'exchanges')`);
}
