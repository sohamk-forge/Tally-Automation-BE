import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";

export async function getClientAudit(companyId, auditCursor = null) {
    const result = await pool.query(`
        SELECT
            a.id,
            a.action,
            a.entity,
            a.entity_id,
            a.metadata,
            a.created_at,
            a.user_id,
            NULLIF(
                TRIM(CONCAT_WS(' ', u.first_name, u.last_name)),
                ''
            ) AS user_name
        FROM ${DB_SCHEMA}.audit_logs a
        LEFT JOIN ${DB_SCHEMA}.users u
            ON u.id = a.user_id
        WHERE a.entity = 'company'
        AND a.entity_id = $1
        AND (
            $2::int IS NULL
            OR (COALESCE(a.created_at, '-infinity'), a.id) < (
                SELECT COALESCE(created_at, '-infinity'), id
                FROM ${DB_SCHEMA}.audit_logs
                WHERE id = $2
                AND entity = 'company'
                AND entity_id = $1
            )
        )
        ORDER BY COALESCE(a.created_at, '-infinity') DESC, a.id DESC
        LIMIT 21
    `, [companyId, auditCursor]);

    const hasMore = result.rows.length > 20;
    const rows = result.rows.slice(0, 20);

    return {
        items: rows.map(row => ({
            id: row.id,
            action: row.action,
            entity: row.entity,
            entityId: row.entity_id,
            metadata: row.metadata,
            createdAt: row.created_at,
            userId: row.user_id,
            userName: row.user_name
        })),
        nextCursor: hasMore ? rows[rows.length - 1].id : null
    };
}
