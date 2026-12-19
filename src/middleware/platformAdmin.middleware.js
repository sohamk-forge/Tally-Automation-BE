import pool from "../db/index.js";
import { DB_SCHEMA } from "../config/db.js";

export function requirePlatformAdmin() {
    return async (req, res, next) => {
        try {
            if (!req.session) {
                return res.status(401).json({
                    status: "error",
                    message: "Authentication required"
                });
            }

            const userId = req.session.getUserId();

            const result = await pool.query(
                `
                SELECT id, role
                FROM ${DB_SCHEMA}.users
                WHERE supertokens_user_id = $1
                LIMIT 1
                `,
                [userId]
            );

            const user = result.rows[0];

            if (!user || ![
                "platform_admin",
                "support_viewer"
            ].includes(user.role)) {
                return res.status(403).json({
                    status: "error",
                    message: "Platform admin access required"
                });
            }

            if (
                user.role === "support_viewer" &&
                !["GET", "HEAD"].includes(req.method)
            ) {
                return res.status(403).json({
                    status: "error",
                    message: "Read-only access"
                });
            }

            req.platformAdmin = {
                id: user.id,
                role: user.role
            };

            return next();

        } catch (error) {
            console.error("PLATFORM ADMIN AUTH:", error.message);

            return res.status(500).json({
                status: "error",
                message: "Authorization check failed"
            });
        }
    };
}