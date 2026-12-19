import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";
import { getConnectorStatus } from "./admin.connector.js";
import { computeClientHealth } from "./admin.health.js";

export async function getClients({
    q,
    status = "active",
    issues = false,
    page = 1,
    limit = 50
}) {
    const offset = (page - 1) * limit;

    const baseQuery = `
        FROM ${DB_SCHEMA}.companies c
        WHERE c.merged_into_company_id IS NULL
        AND (
            $1::text = 'all'
            OR ($1 = 'active' AND c.archived_at IS NULL)
            OR ($1 = 'archived' AND c.archived_at IS NOT NULL)
        )
        AND (
            $2::text IS NULL
            OR c.name ILIKE '%' || $2 || '%'
        )
    `;

    const params = [status, q || null];

    const companyQuery = issues
        ? `SELECT c.id, c.name
           ${baseQuery}
           ORDER BY c.name, c.id`
        : `SELECT c.id, c.name
           ${baseQuery}
           ORDER BY c.name, c.id
           LIMIT $3 OFFSET $4`;

    const [companyResult, countResult] = await Promise.all([
        pool.query(
            companyQuery,
            issues ? params : [...params, limit, offset]
        ),
        issues
            ? Promise.resolve(null)
            : pool.query(
                `SELECT COUNT(*)::int AS total ${baseQuery}`,
                params
            )
    ]);

    const companies = companyResult.rows;

    let total = issues
        ? companies.length
        : countResult.rows[0].total;

    if (!companies.length) {
        return { total, items: [] };
    }

    const companyIds = companies.map(c => c.id);

    const [connectorStatuses, syncResult, pendingResult] =
        await Promise.all([
            getConnectorStatus(companyIds),

            pool.query(`
                SELECT DISTINCT ON (
                    (payload->>'companyId')::int
                )
                    (payload->>'companyId')::int AS company_id,
                    status,
                    completed_at
                FROM ${DB_SCHEMA}.job_logs
                WHERE job_type = 'manual_sync'
                AND (payload->>'companyId')::int = ANY($1::int[])
                ORDER BY
                    (payload->>'companyId')::int,
                    created_at DESC,
                    id DESC
            `, [companyIds]),

            pool.query(`
                SELECT
                    company_id,
                    COUNT(*)::int AS pending_jobs,
                    BOOL_OR(
                        created_at < NOW() - INTERVAL '1 day'
                    ) AS has_old_pending_jobs
                FROM ${DB_SCHEMA}.connector_jobs
                WHERE company_id = ANY($1::int[])
                AND status = 'pending'
                GROUP BY company_id
            `, [companyIds])
        ]);

    const syncMap = new Map(
        syncResult.rows.map(row => [row.company_id, row])
    );

    const pendingMap = new Map(
        pendingResult.rows.map(row => [row.company_id, row])
    );

    let items = companies.map(company => {
        const connector = connectorStatuses[company.id];
        const sync = syncMap.get(company.id);
        const pending = pendingMap.get(company.id);

        return {
            id: company.id,
            name: company.name,
            connector: connector?.connector ?? "offline",
            tally: connector?.tally ?? "unknown",
            lastSyncAt: sync?.completed_at ?? null,
            lastSyncFailed: sync?.status === "failed",
            pendingJobs: pending?.pending_jobs ?? 0,
            hasOldPendingJobs:
                pending?.has_old_pending_jobs ?? false
        };
    });

    if (issues) {
        items = items.filter(
            client => computeClientHealth(client) !== "ok"
        );

        total = items.length;
        items = items.slice(offset, offset + limit);
    }

    if (!items.length) {
        return { total, items: [] };
    }

    const memberResult = await pool.query(`
        SELECT
            company_id,
            COUNT(*)::int AS seats_used
        FROM ${DB_SCHEMA}.company_members
        WHERE company_id = ANY($1::int[])
        GROUP BY company_id
    `, [items.map(item => item.id)]);

    const memberMap = new Map(
        memberResult.rows.map(row => [
            row.company_id,
            row.seats_used
        ])
    );

    items = items.map(item => ({
        ...item,
        seatsUsed: memberMap.get(item.id) ?? 0
    }));

    return { total, items };
}

export async function getClientDetails(companyId) {
    const companyResult = await pool.query(`
        SELECT id, name, created_at
        FROM ${DB_SCHEMA}.companies
        WHERE id = $1
        AND archived_at IS NULL
        AND merged_into_company_id IS NULL
    `, [companyId]);

    const company = companyResult.rows[0];

    if (!company) {
        return null;
    }

    const [
        connectorStatuses,
        syncResult,
        pendingResult,
        memberResult
    ] = await Promise.all([
        getConnectorStatus([companyId]),

        pool.query(`
            SELECT status, completed_at
            FROM ${DB_SCHEMA}.job_logs
            WHERE job_type = 'manual_sync'
            AND (payload->>'companyId')::int = $1
            ORDER BY created_at DESC, id DESC
            LIMIT 1
        `, [companyId]),

        pool.query(`
            SELECT COUNT(*)::int AS pending_jobs
            FROM ${DB_SCHEMA}.connector_jobs
            WHERE company_id = $1
            AND status = 'pending'
        `, [companyId]),

        pool.query(`
            SELECT COUNT(*)::int AS seats_used
            FROM ${DB_SCHEMA}.company_members
            WHERE company_id = $1
        `, [companyId])
    ]);

    const connector = connectorStatuses[companyId];
    const sync = syncResult.rows[0];

    return {
        id: company.id,
        name: company.name,
        created_at: company.created_at,
        connector: connector?.connector ?? "offline",
        tally: connector?.tally ?? "unknown",
        lastSyncAt: sync?.completed_at ?? null,
        openJobs: pendingResult.rows[0].pending_jobs,
        seatsUsed: memberResult.rows[0].seats_used
    };
}