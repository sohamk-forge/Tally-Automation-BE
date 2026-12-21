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
                k.tally_connected,
                k.tally_licensed,
                (k.last_seen_at >= NOW() - $2::interval) AS live
            FROM ${DB_SCHEMA}.connector_api_keys k
            INNER JOIN requested_companies c
                ON c.company_id = k.company_id
            WHERE k.revoked_at IS NULL
                AND (k.expires_at IS NULL OR k.expires_at > NOW())
            ORDER BY
                k.company_id,
                k.last_seen_at DESC NULLS LAST,
                k.id DESC
        )
        SELECT
            c.company_id,
            CASE WHEN k.live THEN 'online' ELSE 'offline' END AS connector,
            -- What an offline connector last said about Tally is out of date.
            CASE
                WHEN k.live AND k.tally_connected IS TRUE THEN 'connected'
                WHEN k.live AND k.tally_connected IS FALSE THEN 'not_reachable'
                ELSE 'unknown'
            END AS tally,
            CASE
                WHEN k.live AND k.tally_licensed IS TRUE THEN 'active'
                WHEN k.live AND k.tally_licensed IS FALSE THEN 'inactive'
                ELSE 'unknown'
            END AS licence,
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