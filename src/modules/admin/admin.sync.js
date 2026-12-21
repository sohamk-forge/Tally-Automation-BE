import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";
import {
    classifyCause,
    parseSteps
} from "./admin.sync.helpers.js";
import { SYNC_COOLDOWN_SECONDS } from "../../config/syncSteps.js";
import { LICENCE_INACTIVE_MESSAGE } from "../../services/tallyLicence.service.js";

export function formatRecentSync(job) {
    const steps = parseSteps(job.raw_response);

    const failedStep = steps.find(
        step => step.status === "fail"
    );

    const hasSuccess = steps.some(
        step => step.status === "ok"
    );

    let result;

    if (job.status === "failed") {
        result = "failed";
    } else if (job.error_message || failedStep) {
        result = hasSuccess ? "partial" : "failed";
    } else {
        result = "ok";
    }

    const durationSec =
        job.started_at && job.completed_at
            ? Math.max(0, Math.round(
                (new Date(job.completed_at) -
                 new Date(job.started_at)) / 1000
            ))
            : null;

    return {
        id: job.id,
        when: job.created_at,
        result,
        durationSec,
        failedStep: failedStep?.step ?? null,
        cause: classifyCause(job.error_message),
        error: job.error_message ?? null,
        steps
    };
}

export async function getRecentSyncs(companyId, limit = 10) {
    const result = await pool.query(`
        SELECT
            id,
            status,
            created_at,
            started_at,
            completed_at,
            error_message,
            raw_response
        FROM ${DB_SCHEMA}.job_logs
        WHERE job_type = 'manual_sync'
          AND (payload->>'companyId')::int = $1
          AND status IN ('completed', 'failed')
        ORDER BY created_at DESC, id DESC
        LIMIT $2
    `, [companyId, limit]);

    return result.rows.map(formatRecentSync);
}

export async function getOpenFailure(companyId) {
    const result = await pool.query(`
        WITH last_good AS (
            SELECT id, created_at, completed_at
            FROM ${DB_SCHEMA}.job_logs
            WHERE job_type = 'manual_sync'
              AND (payload->>'companyId')::int = $1
              AND status = 'completed'
              AND error_message IS NULL
            ORDER BY created_at DESC, id DESC
            LIMIT 1
        ),
        failures AS (
            SELECT
                id,
                created_at,
                error_message
            FROM ${DB_SCHEMA}.job_logs
            WHERE job_type = 'manual_sync'
              AND (payload->>'companyId')::int = $1
              AND (
                  status = 'failed'
                  OR (
                      status = 'completed'
                      AND error_message IS NOT NULL
                  )
              )
              AND (
                  NOT EXISTS (SELECT 1 FROM last_good)
                  OR (created_at, id) > (
                      SELECT created_at, id
                      FROM last_good
                  )
              )
              AND created_at > COALESCE(
                  (
                      SELECT MAX(resolved_at)
                      FROM ${DB_SCHEMA}.sync_failure_resolutions
                      WHERE company_id = $1
                  ),
                  '-infinity'
              )
        )
        SELECT
            COUNT(*)::int AS failure_count,
            MIN(created_at) AS failing_since,
            (
                SELECT completed_at
                FROM last_good
            ) AS last_good_at,
            (
                SELECT error_message
                FROM failures
                ORDER BY created_at DESC, id DESC
                LIMIT 1
            ) AS latest_error
        FROM failures
    `, [companyId]);

    const row = result.rows[0];

    if (!row.failure_count) {
        return null;
    }

    return {
        failingSince: row.failing_since,
        failureCount: row.failure_count,
        lastGoodAt: row.last_good_at,
        cause: classifyCause(row.latest_error)
    };
}

export async function getStuckJobs(companyId) {
    const result = await pool.query(`
        WITH pending_jobs AS (
            SELECT job_type, created_at
            FROM ${DB_SCHEMA}.connector_jobs
            WHERE company_id = $1
              AND status = 'pending'
        ),
        top_types AS (
            SELECT
                job_type,
                COUNT(*)::int AS count
            FROM pending_jobs
            GROUP BY job_type
            ORDER BY count DESC, job_type ASC
            LIMIT 5
        )
        SELECT
            COUNT(*)::int AS count,
            MIN(created_at) AS oldest_created_at,
            COALESCE(
                (
                    SELECT json_agg(
                        json_build_object(
                            'jobType', job_type,
                            'count', count
                        )
                        ORDER BY count DESC, job_type ASC
                    )
                    FROM top_types
                ),
                '[]'::json
            ) AS top_types
        FROM pending_jobs
    `, [companyId]);

    const row = result.rows[0];

    return {
        count: row.count,
        oldestCreatedAt: row.oldest_created_at,
        topTypes: row.top_types
    };
}

export async function getCooldownEndsAt(companyId) {
    const result = await pool.query(`
        SELECT
            created_at + ($2::int * INTERVAL '1 second')
                AS cooldown_ends_at
        FROM ${DB_SCHEMA}.job_logs
        WHERE job_type = 'manual_sync'
          AND (payload->>'companyId')::int = $1
          -- Same rule as the sync route: a sync refused for the licence starts no cooldown.
          AND COALESCE(error_message, '') <> $3
        ORDER BY created_at DESC, id DESC
        LIMIT 1
    `, [companyId, SYNC_COOLDOWN_SECONDS, LICENCE_INACTIVE_MESSAGE]);

    return result.rows[0]?.cooldown_ends_at ?? null;
}