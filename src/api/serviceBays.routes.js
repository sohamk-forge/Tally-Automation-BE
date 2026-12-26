import express from "express";
import { DB_SCHEMA } from "../config/db.js";

function parseId(value) {
    if (
        !["string", "number"].includes(typeof value) ||
        !/^\d+$/.test(String(value))
    ) {
        return null;
    }

    const id = Number(value);

    return Number.isSafeInteger(id) &&
        id > 0 &&
        id <= 2147483647
        ? id
        : null;
}

export function createServiceBaysRouter({ db, auth }) {

    const router = express.Router();

    // POST /api/service-bays
    router.post("/", auth, async (req, res) => {

        try {

            const { company_id, branch_id, bay_code } =
                req.body || {};

            const companyId = parseId(company_id);
            const branchId = parseId(branch_id);

            // 1. Validate company and branch IDs
            if (!companyId || !branchId) {
                return res.status(400).json({
                    success: false,
                    message:
                        "Valid company_id and branch_id are required"
                });
            }

            // 2. Validate bay code
            if (
                typeof bay_code !== "string" ||
                !bay_code.trim()
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Bay code is required"
                });
            }

            const bayCode = bay_code.trim();

            // 3. Check authentication
            if (!req.session) {
                return res.status(401).json({
                    success: false,
                    message: "Unauthenticated"
                });
            }

            // 4. Authorize admin, validate branch
            //    and insert bay atomically
            const { rows } = await db.query(
                `
                WITH authorized_admin AS (
                    SELECT cm.company_id
                    FROM ${DB_SCHEMA}.company_members cm

                    JOIN ${DB_SCHEMA}.users u
                        ON u.id = cm.user_id

                    JOIN ${DB_SCHEMA}.companies c
                        ON c.id = cm.company_id

                    WHERE u.supertokens_user_id = $1
                        AND cm.company_id = $2
                        AND cm.role = 'admin'
                        AND cm.is_it_team = FALSE
                        AND c.archived_at IS NULL
                ),

                valid_branch AS (
                    SELECT b.company_id, b.id
                    FROM ${DB_SCHEMA}.branches b

                    JOIN authorized_admin a
                        ON a.company_id = b.company_id

                    WHERE b.company_id = $2
                        AND b.id = $3
                        AND b.is_active = TRUE
                ),

                inserted_bay AS (
                    INSERT INTO ${DB_SCHEMA}.service_bays (
                        company_id,
                        branch_id,
                        bay_code,
                        bay_type,
                        is_active
                    )

                    SELECT
                        company_id,
                        id,
                        $4,
                        NULL,
                        TRUE
                    FROM valid_branch

                    ON CONFLICT ON CONSTRAINT
                        service_bays_company_branch_code_uq
                    DO NOTHING

                    RETURNING
                        id AS bay_id,
                        company_id,
                        branch_id,
                        bay_code,
                        bay_type,
                        is_active,
                        created_at
                )

                SELECT
                    EXISTS (
                        SELECT 1 FROM authorized_admin
                    ) AS is_admin,

                    EXISTS (
                        SELECT 1 FROM valid_branch
                    ) AS is_valid_branch,

                    i.*

                FROM (SELECT 1) base
                LEFT JOIN inserted_bay i ON TRUE
                `,
                [
                    req.session.getUserId(),
                    companyId,
                    branchId,
                    bayCode
                ]
            );

            const result = rows[0];

            // 5. Admin permission validation
            if (!result.is_admin) {
                return res.status(403).json({
                    success: false,
                    message:
                        "Only this company's admin can create service bays"
                });
            }

            // 6. Branch validation
            if (!result.is_valid_branch) {
                return res.status(400).json({
                    success: false,
                    message:
                        "Invalid or inactive branch for this company"
                });
            }

            // 7. Duplicate bay validation
            if (!result.bay_id) {
                return res.status(409).json({
                    success: false,
                    message:
                        "Bay code already exists in this branch"
                });
            }

            const {
                is_admin,
                is_valid_branch,
                ...bay
            } = result;

            // 8. Return successful response
            return res.status(201).json({
                success: true,
                message: "Service bay created successfully",
                data: bay
            });

        } catch (err) {

            console.error(
                "CREATE SERVICE BAY ERROR:",
                err.message
            );

            return res.status(500).json({
                success: false,
                message: "Failed to create service bay"
            });
        }
    });

    return router;
}