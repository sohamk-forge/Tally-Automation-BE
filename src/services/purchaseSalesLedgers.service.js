// Fills company_purchase_sales_ledgers from all_ledger_details (written by the ALL LEDGERS
// step earlier in the same sync) instead of asking Tally again for the same ledgers.
//
// Same selection as the old Tally filter: ledgers whose direct parent is exactly
// "Purchase Accounts" or "Sales Accounts". Ledgers deleted in Tally (all_ledger_details
// marks them deleted_at) are removed here too; the old sync only ever added rows,
// so a ledger deleted in Tally stayed in the purchase/sales list forever.

const PARENTS = ["purchase accounts", "sales accounts"];

export const ledgerTypeOf = (parentGroup) => {
  const p = String(parentGroup || "").toLowerCase().trim();
  if (p.includes("purchase")) return "PURCHASE";
  if (p.includes("sales")) return "SALES";
  return null;
};

// Returns null when all_ledger_details has no live ledgers for the company (ALL LEDGERS
// failed or never ran): the caller then falls back to the Tally request.
export async function syncPurchaseSalesFromLedgers(client, companyId) {
  const live = await client.query(
    `SELECT count(*)::int AS n FROM app_test.all_ledger_details WHERE company_id = $1 AND deleted_at IS NULL`,
    [companyId]
  );
  if (!live.rows[0]?.n) return null;

  const { rows: ledgers } = await client.query(
    `SELECT ledger_name, parent_group
       FROM app_test.all_ledger_details
      WHERE company_id = $1 AND deleted_at IS NULL
        AND lower(trim(parent_group)) = ANY($2::text[])`,
    [companyId, PARENTS]
  );

  let inserted = 0, updated = 0;
  const names = [];
  for (const l of ledgers) {
    const ledgerType = ledgerTypeOf(l.parent_group);
    if (!l.ledger_name || !ledgerType) continue;
    names.push(l.ledger_name);

    const existing = await client.query(
      `SELECT id FROM app_test.company_purchase_sales_ledgers WHERE company_id = $1 AND ledger_name = $2`,
      [companyId, l.ledger_name]
    );
    if (existing.rows.length) {
      await client.query(
        `UPDATE app_test.company_purchase_sales_ledgers SET parent_group=$1, ledger_type=$2, updated_at=NOW() WHERE id=$3`,
        [l.parent_group, ledgerType, existing.rows[0].id]
      );
      updated++;
    } else {
      await client.query(
        `INSERT INTO app_test.company_purchase_sales_ledgers
           (company_id, ledger_name, parent_group, ledger_type, created_at, updated_at)
         VALUES ($1, $2, $3, $4, NOW(), NOW())`,
        [companyId, l.ledger_name, l.parent_group, ledgerType]
      );
      inserted++;
    }
  }

  const removed = await client.query(
    `DELETE FROM app_test.company_purchase_sales_ledgers
      WHERE company_id = $1 AND NOT (ledger_name = ANY($2::text[]))
      RETURNING ledger_name`,
    [companyId, names]
  );

  return {
    inserted, updated, ignored: 0, total: ledgers.length,
    removed: removed.rowCount || 0,
    removedNames: (removed.rows || []).map((r) => r.ledger_name),
  };
}
