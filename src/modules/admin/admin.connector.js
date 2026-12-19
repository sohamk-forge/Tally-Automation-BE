import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";
import {
    CONNECTOR_ONLINE_WINDOW
} from "../../services/connectorOwner.service.js";

export async function getConnectorStatus(companyIds) {
    if (!companyIds.length) {
        return {};
    }

    const query = `
        WITH requested_companies AS (
            SELECT DISTINCT unnest($1::int[]) AS company_id
        ),
        latest_connector AS (
            SELECT DISTINCT ON (k.company_id)
                k.company_id,
                k.last_seen_at,
                k.tally_connected
            FROM ${DB_SCHEMA}.connector_api_keys k
            INNER JOIN requested_companies c
                ON c.company_id = k.company_id
            WHERE k.revoked_at IS NULL
            ORDER BY
                k.company_id,
                k.last_seen_at DESC NULLS LAST,
                k.id DESC
        )
        SELECT
            c.company_id,
            CASE
                WHEN k.last_seen_at >= NOW() - $2::interval
                THEN 'online'
                ELSE 'offline'
            END AS connector,
            CASE
                WHEN k.tally_connected IS TRUE
                THEN 'connected'
                WHEN k.tally_connected IS FALSE
                THEN 'not_reachable'
                ELSE 'unknown'
            END AS tally,
            k.last_seen_at AS "lastSeenAt"
        FROM requested_companies c
        LEFT JOIN latest_connector k
            ON k.company_id = c.company_id;
    `;

    const { rows } = await pool.query(query, [
        companyIds,
        CONNECTOR_ONLINE_WINDOW
    ]);

    return Object.fromEntries(
        rows.map(({ company_id, ...status }) => [
            company_id,
            status
        ])
    );
}