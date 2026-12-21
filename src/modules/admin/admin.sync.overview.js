import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";
import { classifyCause } from "./admin.sync.helpers.js";

const RANGE_INTERVALS = Object.freeze({
    "24h": "24 hours",
    "7d": "7 days"
});

export async function getSyncOverviewRows(range = "24h") {
    const interval = RANGE_INTERVALS[range];

    if (!interval) {
        throw new Error("Invalid sync health range");
    }

    const result = await pool.query(`
        WITH active_companies AS (
            SELECT id, name
            FROM ${DB_SCHEMA}.companies
            WHERE archived_at IS NULL
              AND merged_into_company_id IS NULL
        ),

        latest_good AS (
            SELECT DISTINCT ON (c.id)
                c.id AS company_id,
                j.id AS sync_id,
                j.created_at,
                j.completed_at
            FROM active_companies c
            JOIN ${DB_SCHEMA}.job_logs j
              ON (j.payload->>'companyId')::int = c.id
            WHERE j.job_type = 'manual_sync'
              AND j.status = 'completed'
              AND j.error_message IS NULL
            ORDER BY c.id, j.created_at DESC, j.id DESC
        ),

        failing_syncs AS (
            SELECT
                c.id AS company_id,
                c.name,
                j.id AS sync_id,
                j.created_at,
                j.error_message,
                g.completed_at AS last_good_at
            FROM active_companies c
            JOIN ${DB_SCHEMA}.job_logs j
              ON (j.payload->>'companyId')::int = c.id
            LEFT JOIN latest_good g
              ON g.company_id = c.id
            WHERE j.job_type = 'manual_sync'
              AND j.created_at >= NOW() - $1::interval
              AND (
                  j.status = 'failed'
                  OR (
                      j.status = 'completed'
                      AND j.error_message IS NOT NULL
                  )
              )
              AND (
                  g.sync_id IS NULL
                  OR (j.created_at, j.id) >
                     (g.created_at, g.sync_id)
              )
              AND NOT EXISTS (
                  SELECT 1
                  FROM ${DB_SCHEMA}.sync_failure_resolutions r
                  WHERE r.company_id = c.id
                    AND r.resolved_at >= j.created_at
              )
        ),

        failure_summary AS (
            SELECT
                company_id,
                name,
                MIN(created_at) AS failing_since,
                MAX(last_good_at) AS last_good_at,
                COUNT(*)::int AS failures
            FROM failing_syncs
            GROUP BY company_id, name
        ),

        latest_failure AS (
            SELECT DISTINCT ON (company_id)
                company_id,
                error_message
            FROM failing_syncs
            ORDER BY company_id, created_at DESC, sync_id DESC
        ),

        stuck_jobs AS (
            SELECT
                j.company_id,
                COUNT(*)::int AS count
            FROM ${DB_SCHEMA}.connector_jobs j
            JOIN failure_summary f
              ON f.company_id = j.company_id
            WHERE j.status = 'pending'
            GROUP BY j.company_id
        )

        SELECT
            (
                SELECT COUNT(*)::int
                FROM active_companies
            ) AS total_clients,

            COALESCE(
                (
                    SELECT json_agg(
                        json_build_object(
                            'id', f.company_id,
                            'name', f.name,
                            'failingSince', f.failing_since,
                            'lastGoodAt', f.last_good_at,
                            'errorMessage', l.error_message,
                            'failures', f.failures,
                            'stuckJobs', COALESCE(s.count, 0)
                        )
                        ORDER BY f.failing_since, f.company_id
                    )
                    FROM failure_summary f
                    JOIN latest_failure l
                      ON l.company_id = f.company_id
                    LEFT JOIN stuck_jobs s
                      ON s.company_id = f.company_id
                ),
                '[]'::json
            ) AS clients
    `, [interval]);

    return {
        totalClients: result.rows[0].total_clients,
        clients: result.rows[0].clients.map(
            ({ errorMessage, ...client }) => ({
                ...client,
                cause: classifyCause(errorMessage)
            })
        )
    };
}
export function buildSyncOverview(
    overview,
    cause = "all",
    summaryOnly = false
) {
    const allClients = overview.clients;

    const causeCounts = {};

    for (const client of allClients) {
        if (client.cause) {
            // Weighted by failed syncs, not by clients.
            causeCounts[client.cause] =
                (causeCounts[client.cause] || 0) + client.failures;
        }
    }

    const topCause = Object.entries(causeCounts)
        .sort((a, b) =>
            b[1] - a[1] || a[0].localeCompare(b[0])
        )[0]?.[0] ?? null;

    const summary = {
        failingClients: allClients.length,
        totalClients: overview.totalClients,
        failedSyncs: allClients.reduce(
            (total, client) => total + client.failures,
            0
        ),
        topCause
    };

    if (summaryOnly) {
        return { summary };
    }

    const clients = cause === "all"
        ? allClients
        : allClients.filter(
            client => client.cause === cause
        );

    return {
        summary,
        clients
    };
}

export async function getSyncOverview({
    range = "24h",
    cause = "all",
    summaryOnly = false
} = {}) {
    const overview = await getSyncOverviewRows(range);

    return buildSyncOverview(
        overview,
        cause,
        summaryOnly
    );
}