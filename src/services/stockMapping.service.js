// The link between a Tally stock item and the model or accessory offered at booking.
import { DB_SCHEMA as S } from "../config/db.js";

const TABLES = ["vehicle_models", "accessories", "ignored_stock_items"];

// Item names are compared ignoring case and repeated spaces (same rule as stockKey).
const key = (column) => `regexp_replace(lower(trim(${column})), '\\s+', ' ', 'g')`;

export function parseGuid(raw) {
  const value = raw && typeof raw === "object" ? raw._ ?? raw["#text"] : raw;
  return String(value ?? "").trim() || null;
}

// Run after a stock item sync. A renamed item keeps its GUID in Tally, so the
// record moves to the new name; without a GUID nothing is guessed.
export async function followTallyRenames(db, companyId) {
  let renamed = 0;
  for (const table of TABLES) {
    const moved = await db.query(`
      UPDATE ${S}.${table} t
         SET previous_tally_name = CASE
               WHEN ${key("COALESCE(t.previous_tally_name, t.tally_item_name)")} = ${key("s.item_name")} THEN NULL
               ELSE COALESCE(t.previous_tally_name, t.tally_item_name) END,
             tally_item_name = s.item_name
        FROM ${S}.stock_group_summary s
       WHERE t.company_id = $1 AND s.company_id = t.company_id AND s.deleted_at IS NULL
         AND s.tally_guid = t.tally_guid
         AND ${key("s.item_name")} <> ${key("t.tally_item_name")}
         AND NOT EXISTS (SELECT 1 FROM ${S}.stock_group_summary o
              WHERE o.company_id = t.company_id AND o.deleted_at IS NULL
                AND o.tally_guid = t.tally_guid AND ${key("o.item_name")} = ${key("t.tally_item_name")})
         AND NOT EXISTS (SELECT 1 FROM ${S}.${table} x
              WHERE x.company_id = t.company_id AND x.id <> t.id
                AND ${key("x.tally_item_name")} = ${key("s.item_name")})
    `, [companyId]);
    renamed += moved.rowCount;

    await db.query(`
      UPDATE ${S}.${table} t
         SET tally_guid = s.tally_guid
        FROM ${S}.stock_group_summary s
       WHERE t.company_id = $1 AND s.company_id = t.company_id AND s.deleted_at IS NULL
         AND s.tally_guid IS NOT NULL AND t.tally_guid IS DISTINCT FROM s.tally_guid
         AND ${key("s.item_name")} = ${key("t.tally_item_name")}
    `, [companyId]);
  }
  return renamed;
}
