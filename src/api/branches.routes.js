import express from "express";
import { DB_SCHEMA } from "../config/db.js";

export function createBranchesRouter({ db, auth }) {
    const router = express.Router();

    router.get("/", auth, async (req, res) => {
        const raw = req.query.company_id;

        const companyId =
            typeof raw === "string" && /^\d+$/.test(raw)
                ? Number(raw)
                : NaN;

        if (
            !Number.isSafeInteger(companyId) ||
            companyId <= 0 ||
            companyId > 2147483647
        ) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id is required"
            });
        }

        if (!req.session) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated"
            });
        }

        try {
            const { rows } = await db.query(
                `
                SELECT
                    b.id,
                    b.code,
                    b.name,
                    b.is_active
                FROM ${DB_SCHEMA}.company_members cm

                JOIN ${DB_SCHEMA}.users u
                    ON u.id = cm.user_id

                JOIN ${DB_SCHEMA}.companies c
                    ON c.id = cm.company_id

                LEFT JOIN ${DB_SCHEMA}.branches b
                    ON b.company_id = cm.company_id
                    AND b.is_active = TRUE

                WHERE u.supertokens_user_id = $1
                    AND cm.company_id = $2
                    AND cm.role = 'admin'
                    AND cm.is_it_team = FALSE
                    AND c.archived_at IS NULL

                ORDER BY b.name, b.id
                `,
                [req.session.getUserId(), companyId]
            );

            if (rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: "Only this company's admin can view its branches"
                });
            }

            return res.status(200).json({
                success: true,
                data: rows.filter(branch => branch.id !== null)
            });

        } catch (err) {
            console.error("ADMIN BRANCH LIST ERROR:", err.message);

            return res.status(500).json({
                success: false,
                message: "Failed to fetch branches"
            });
        }
    });

    return router;
}