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

        // PATCH /api/service-bays/:id
    router.patch("/:id", auth, async (req, res) => {

        let client;

        const fail = (status, message) => {
            throw Object.assign(
                new Error(message),
                { status }
            );
        };

        try {

            const bayId = parseId(req.params.id);

            const {
                company_id,
                branch_id,
                bay_type
            } = req.body || {};

            const companyId = parseId(company_id);
            const branchId = parseId(branch_id);

            // 1. Validate IDs
            if (!bayId || !companyId || !branchId) {

                fail(
                    400,
                    "Valid bay id, company_id and branch_id are required"
                );
            }

            // 2. Validate bay type
            const allowedTypes = [
                "quick_repair",
                "service",
                "insurance_warranty"
            ];

            if (
                bay_type !== null &&
                !allowedTypes.includes(bay_type)
            ) {

                fail(
                    400,
                    "Invalid bay_type. Allowed values are quick_repair, service, insurance_warranty or null"
                );
            }

            // 3. Authenticate user
            if (!req.session) {

                fail(401, "Unauthenticated");
            }

            client = await db.connect();

            await client.query(
                "BEGIN ISOLATION LEVEL READ COMMITTED"
            );

            // 4. Validate company admin
            const admin = await client.query(
                `
                SELECT 1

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

                LIMIT 1
                `,
                [
                    req.session.getUserId(),
                    companyId
                ]
            );

            if (!admin.rowCount) {

                fail(
                    403,
                    "Only this company's admin can configure service bays"
                );
            }

            // 5. Validate active branch
            const branch = await client.query(
                `
                SELECT id
                FROM ${DB_SCHEMA}.branches
                WHERE company_id = $1
                    AND id = $2
                    AND is_active = TRUE
                `,
                [companyId, branchId]
            );

            if (!branch.rowCount) {

                fail(
                    400,
                    "Invalid or inactive branch for this company"
                );
            }

            // 6. Find and lock the service bay
            const bayResult = await client.query(
                `
                SELECT
                    id,
                    bay_code,
                    bay_type

                FROM ${DB_SCHEMA}.service_bays

                WHERE id = $1
                    AND company_id = $2
                    AND branch_id = $3
                    AND is_active = TRUE

                FOR UPDATE
                `,
                [
                    bayId,
                    companyId,
                    branchId
                ]
            );

            if (!bayResult.rowCount) {

                fail(
                    404,
                    "Active service bay not found"
                );
            }

            const bay = bayResult.rows[0];

            // 7. Check if bay is currently busy
            const busy = await client.query(
                `
                SELECT id

                FROM ${DB_SCHEMA}.job_cards

                WHERE company_id = $1
                    AND branch_id = $2
                    AND bay = $3
                    AND status = 'ON_BAY'

                LIMIT 1
                `,
                [
                    companyId,
                    branchId,
                    bay.bay_code
                ]
            );

            if (busy.rowCount) {

                fail(
                    409,
                    "Bay is busy, so its use cannot change"
                );
            }

            // 8. Update bay type
            const updated = await client.query(
                `
                UPDATE ${DB_SCHEMA}.service_bays

                SET
                    bay_type = $1,
                    updated_at = NOW()

                WHERE id = $2
                    AND company_id = $3
                    AND branch_id = $4

                RETURNING
                    id AS bay_id,
                    company_id,
                    branch_id,
                    bay_code,
                    bay_type,
                    is_active,
                    updated_at
                `,
                [
                    bay_type,
                    bayId,
                    companyId,
                    branchId
                ]
            );

            await client.query("COMMIT");

            // 9. Return success
            return res.status(200).json({
                success: true,
                message:
                    "Service bay type updated successfully",
                data: updated.rows[0]
            });

        } catch (error) {

            if (client) {
                await client.query("ROLLBACK")
                    .catch(console.error);
            }

            if (!error.status) {
                console.error(
                    "[Configure Service Bay]",
                    error
                );
            }

            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Failed to update service bay type"
            });

        } finally {

            client?.release();
        }
    });

    return router;
}