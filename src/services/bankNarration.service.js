import pool from "../db/index.js";
import { DB_SCHEMA } from "../config/db.js";
import { normalizeSettings } from "./bankNarrationRules.js";

const TABLE = `${DB_SCHEMA}.banking_narration_settings`;

export async function getNarrationSettings(companyId) {
  try {
    const result = await pool.query(`SELECT settings FROM ${TABLE} WHERE company_id = $1`, [companyId]);
    return normalizeSettings(result.rows[0]?.settings);
  } catch (err) {
    // Table not migrated yet: keep pushing as before (narration at the bottom).
    if (err.code === "42P01") return normalizeSettings(null);
    throw err;
  }
}

export async function saveNarrationSettings(companyId, settings) {
  const clean = normalizeSettings(settings);
  await pool.query(
    `INSERT INTO ${TABLE} (company_id, settings, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (company_id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = NOW()`,
    [companyId, JSON.stringify(clean)]
  );
  return clean;
}
