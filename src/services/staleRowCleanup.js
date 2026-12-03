// Removes rows of a per-company snapshot table that Tally no longer returns
// (ledger deleted in Tally, or moved out of the groups the export filters on).
// Without this a sync only upserts, so a ledger that left the Bank / Cash
// groups stayed in bank_accounts forever and kept showing as "Banking".
//
// A row is kept if its GUID or its MASTERID was in this sync's response
// (upsertRecord can match an existing row by MASTERID, so the stored GUID
// may differ from the one Tally sent).
//
// Guard: never run on an empty response. Every Tally company has at least the
// default "Cash" ledger under Cash-in-Hand, so an empty bank export means the
// request failed or returned nothing useful, and deleting would wipe the table.

const ALLOWED_TABLES = new Set(["app_test.bank_accounts"]);

export async function deleteRowsMissingFromTally(client, tableName, companyId, seenGuids, seenMasterIds) {
  if (!ALLOWED_TABLES.has(tableName)) {
    throw new Error(`Stale-row cleanup not allowed for table: ${tableName}`);
  }
  const guids = [...new Set((seenGuids || []).filter(Boolean).map(String))];
  const masterIds = [...new Set((seenMasterIds || []).filter(Boolean).map(String))];

  if (!companyId || guids.length === 0) {
    return { deleted: 0, skipped: true, reason: "empty_response" };
  }

  const result = await client.query(
    `DELETE FROM ${tableName}
      WHERE company_id = $1
        AND NOT (guid = ANY($2::text[])
                 OR (master_id IS NOT NULL AND master_id::text = ANY($3::text[])))
      RETURNING ledger_name`,
    [companyId, guids, masterIds]
  );

  return {
    deleted: result.rowCount || 0,
    skipped: false,
    removed: (result.rows || []).map((r) => r.ledger_name),
  };
}
