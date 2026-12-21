import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";
import { EDITABLE_PAGE_KEYS, EDITABLE_ROLES, getRolePermissionMatrix } from "../../utils/pagePermissions.js";
import { getClientSettings, LIMIT_COLUMNS } from "./admin.settings.js";
import { getOpenFailure } from "./admin.sync.js";

export class AdminError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

// One transaction per change, with the company locked so two admins cannot interleave.
async function inCompany(companyId, work) {
    const db = await pool.connect();
    try {
        await db.query("BEGIN");
        const found = await db.query(`
            SELECT id FROM ${DB_SCHEMA}.companies
            WHERE id = $1 AND archived_at IS NULL AND merged_into_company_id IS NULL
            FOR UPDATE
        `, [companyId]);
        if (!found.rows.length) throw new AdminError(404, "Company not found");

        const result = await work(db);
        await db.query("COMMIT");
        return result;
    } catch (error) {
        await db.query("ROLLBACK");
        throw error;
    } finally {
        db.release();
    }
}

const writeAudit = (db, adminId, companyId, action, metadata) =>
    db.query(`
        INSERT INTO ${DB_SCHEMA}.audit_logs (user_id, action, entity, entity_id, metadata, log_type, created_at)
        VALUES ($1, $2, 'company', $3, $4, 'INFO', now())
    `, [adminId, action, companyId, JSON.stringify(metadata)]);

/**
 * Applies only what differs from the current values and records each difference, so the audit tab can
 * show and undo it. Change keys: plan, status, l:<limit>, s:<switch>, al:<alert>, a:<addon>, p:<page>:<role>.
 */
export const saveClientConfig = (companyId, body, adminId) =>
    inCompany(companyId, async (db) => {
        const current = await getClientSettings(companyId, db);
        const changes = [];
        const changed = (key, from, to) => {
            if (to === undefined || from === to) return false;
            changes.push({ key, from, to });
            return true;
        };

        const planRow = {};
        if (changed("plan", current.plan, body.plan)) planRow.plan = body.plan;
        if (changed("status", current.clientStatus, body.clientStatus)) planRow.client_status = body.clientStatus;
        for (const [key, value] of Object.entries(body.limits ?? {})) {
            if (changed(`l:${key}`, current.limits[key], value)) planRow[LIMIT_COLUMNS[key]] = value;
        }
        const columns = Object.keys(planRow);
        if (columns.length) {
            // Column names come from the fixed list above, never from the request.
            await db.query(`
                INSERT INTO ${DB_SCHEMA}.company_plans (company_id, updated_by, ${columns.join(", ")})
                VALUES ($1, $2, ${columns.map((_, i) => `$${i + 3}`).join(", ")})
                ON CONFLICT (company_id) DO UPDATE SET
                    ${columns.map((c) => `${c} = EXCLUDED.${c}`).join(", ")},
                    updated_by = EXCLUDED.updated_by, updated_at = now()
            `, [companyId, adminId, ...Object.values(planRow)]);
        }

        const switches = {};
        const alerts = {};
        for (const [key, value] of Object.entries(body.switches ?? {})) {
            if (changed(`s:${key}`, current.switches[key], value)) switches[key] = value;
        }
        for (const [key, value] of Object.entries(body.alerts ?? {})) {
            if (changed(`al:${key}`, current.alerts[key], value)) alerts[key] = value;
        }
        if (Object.keys(switches).length || Object.keys(alerts).length) {
            await db.query(`
                INSERT INTO ${DB_SCHEMA}.company_admin_settings (company_id, switches, alerts, updated_by)
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (company_id) DO UPDATE SET
                    switches = company_admin_settings.switches || EXCLUDED.switches,
                    alerts = company_admin_settings.alerts || EXCLUDED.alerts,
                    updated_by = EXCLUDED.updated_by, updated_at = now()
            `, [companyId, JSON.stringify(switches), JSON.stringify(alerts), adminId]);
        }

        // The two below take effect for the client immediately.
        if (body.addons) {
            const { rows } = await db.query(
                `SELECT feature_key, enabled FROM ${DB_SCHEMA}.company_feature_flags WHERE company_id = $1`,
                [companyId]
            );
            const enabled = new Map(rows.map((r) => [r.feature_key, r.enabled]));
            for (const [key, value] of Object.entries(body.addons)) {
                if (!changed(`a:${key}`, enabled.get(key) ?? false, value)) continue;
                await db.query(`
                    INSERT INTO ${DB_SCHEMA}.company_feature_flags (company_id, feature_key, enabled)
                    VALUES ($1, $2, $3)
                    ON CONFLICT (company_id, feature_key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
                `, [companyId, key, value]);
            }
        }

        if (body.pages) {
            const matrix = await getRolePermissionMatrix(companyId);
            for (const role of EDITABLE_ROLES) {
                for (const page of EDITABLE_PAGE_KEYS) {
                    const value = body.pages[role]?.[page];
                    if (!changed(`p:${page}:${role}`, matrix[role][page], value)) continue;
                    await db.query(`
                        INSERT INTO ${DB_SCHEMA}.company_role_permissions (company_id, role, page_key, enabled)
                        VALUES ($1, $2, $3, $4)
                        ON CONFLICT (company_id, role, page_key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
                    `, [companyId, role, page, value]);
                }
            }
        }

        if (changes.length) {
            await writeAudit(db, adminId, companyId, "admin_config_update", { reason: body.reason, changes });
        }
        return { changes };
    });

export async function resolveSyncFailure(companyId, note, adminId) {
    return inCompany(companyId, async (db) => {
        if (!(await getOpenFailure(companyId))) throw new AdminError(409, "There is no open failure to resolve");
        await db.query(
            `INSERT INTO ${DB_SCHEMA}.sync_failure_resolutions (company_id, resolved_by, note) VALUES ($1, $2, $3)`,
            [companyId, adminId, note]
        );
        await writeAudit(db, adminId, companyId, "admin_sync_resolved", { reason: note });
        return null;
    });
}
