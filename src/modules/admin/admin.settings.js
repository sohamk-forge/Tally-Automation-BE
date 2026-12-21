import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";

// What a company has until someone changes it: everything on, nothing limited.
export const DEFAULT_SWITCHES = Object.freeze({
    pushes: true, sync: true, autosync: true, bulk: true, ocr: true, readonly: false
});
export const DEFAULT_ALERTS = Object.freeze({
    consecutive: 3, hours: 6, email: true, chat: false
});
export const LIMIT_COLUMNS = Object.freeze({
    seats: "seat_limit", rows: "row_limit", cooldown: "cooldown_minutes", mb: "max_file_mb"
});

// Saved for the admin dashboard only: the client app does not enforce switches or limits yet.
export async function getClientSettings(companyId, db = pool) {
    const [plans, settings] = await Promise.all([
        db.query(`SELECT * FROM ${DB_SCHEMA}.company_plans WHERE company_id = $1`, [companyId]),
        db.query(`SELECT switches, alerts FROM ${DB_SCHEMA}.company_admin_settings WHERE company_id = $1`, [companyId])
    ]);
    const plan = plans.rows[0] ?? {};

    return {
        plan: plan.plan ?? null,
        clientStatus: plan.client_status ?? null,
        limits: Object.fromEntries(
            Object.entries(LIMIT_COLUMNS).map(([key, column]) => [key, plan[column] ?? null])
        ),
        switches: { ...DEFAULT_SWITCHES, ...settings.rows[0]?.switches },
        alerts: { ...DEFAULT_ALERTS, ...settings.rows[0]?.alerts }
    };
}
