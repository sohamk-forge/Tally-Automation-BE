import express from "express";

import pool from "../db/index.js";
import cameraPool from "../db/cameraDb.js";

import {
    resolveUserId
} from "../utils/resolveUserId.js";

import {
    assertCompanyAccess
} from "../middleware/companyAccess.middleware.js";

import {
    createServiceJobEntry
} from "../services/serviceJobEntry.service.js";

const router = express.Router();

const DB_SCHEMA = "app_test";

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

// GET /api/cameras/detections
router.get("/detections", async (req, res) => {

    try {

        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        const status = req.query.status ?? "confirmed";

        const limit = req.query.limit === undefined
            ? 50
            : parseId(req.query.limit);

        // 1. Validate company and branch
        if (!companyId || !branchId) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id and branch_id are required"
            });
        }

        // 2. Validate status filter
        if (![
            "confirmed",
            "low_confidence",
            "unclassified",
            "all"
        ].includes(status)) {

            return res.status(400).json({
                success: false,
                message: "Invalid detection status"
            });
        }

        // 3. Validate limit
        if (!limit || limit > 100) {
            return res.status(400).json({
                success: false,
                message: "Limit must be between 1 and 100"
            });
        }

        // 4. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 5. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        // 6. Validate admin or manager role
        const access = await pool.query(`

            SELECT 1

            FROM ${DB_SCHEMA}.member_roles mr

            JOIN ${DB_SCHEMA}.roles r
                ON r.company_id = mr.company_id
                AND r.id = mr.role_id

            JOIN ${DB_SCHEMA}.company_members cm
                ON cm.company_id = mr.company_id
                AND cm.user_id = mr.user_id

            WHERE mr.company_id = $1
                AND mr.user_id = $2
                AND mr.revoked_at IS NULL
                AND r.is_active = true
                AND cm.is_it_team = false
                AND r.key IN ('admin', 'manager')

                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = $3
                )

            LIMIT 1

        `, [companyId, userId, branchId]);

        if (!access.rowCount) {
            return res.status(403).json({
                success: false,
                message: "Manager or admin access required for this branch"
            });
        }

        // 7. Validate active branch
        const branch = await pool.query(`

            SELECT id, name
            FROM ${DB_SCHEMA}.branches
            WHERE company_id = $1
                AND id = $2
                AND is_active = true

        `, [companyId, branchId]);

        if (!branch.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Active company branch not found"
            });
        }

        // 8. Fetch mapped cameras from local database
        const cameras = await pool.query(`

            SELECT
                id,
                camera_id,
                camera_name,
                direction

            FROM ${DB_SCHEMA}.service_cameras

            WHERE company_id = $1
                AND branch_id = $2
                AND is_active = true

        `, [companyId, branchId]);

        if (!cameras.rowCount) {
            return res.status(200).json({
                success: true,
                message: "No active cameras configured for this branch",
                company_id: companyId,
                branch_id: branchId,
                branch_name: branch.rows[0].name,
                total: 0,
                data: []
            });
        }

        const cameraIds = cameras.rows.map(
            camera => camera.camera_id
        );

        // 9. Fetch detections from remote database
        let detections;

        try {

            detections = await cameraPool.query(`

                SELECT
                    id,
                    camera_id,
                    visit_id,
                    plate_number,
                    status,
                    yolo_confidence,
                    ocr_confidence,
                    tracking_id,
                    vote_support,
                    agreement,
                    detected_at,
                    created_at

                FROM app_test.number_plate_detections

                WHERE camera_id = ANY($1::text[])

                    AND (
                        $2::text = 'all'

                        OR (
                            $2 = 'unclassified'
                            AND status IS NULL
                        )

                        OR status = $2
                    )

                ORDER BY detected_at DESC, id DESC

                LIMIT $3

            `, [cameraIds, status, limit]);

        } catch (error) {

            console.error(
                "[Camera Detection Database]",
                error.code
            );

            return res.status(503).json({
                success: false,
                message: "Camera detection database is unavailable"
            });
        }

        const detectionIds = detections.rows.map(
    row => String(row.id)
);

const localCorrections = await pool.query(`
    SELECT
        detection_id,
        camera_config_id,
        original_plate,
        corrected_plate,
        updated_at

    FROM ${DB_SCHEMA}.service_camera_plate_corrections

    WHERE company_id = $1
        AND branch_id = $2
        AND detection_id = ANY($3::bigint[])

`, [companyId, branchId, detectionIds]);

const localConfirmations = await pool.query(`
    SELECT
        detection_id,
        camera_config_id,
        job_id,
        plate_number

    FROM ${DB_SCHEMA}.service_camera_entry_confirmations

    WHERE company_id = $1
        AND branch_id = $2
        AND detection_id = ANY($3::bigint[])

`, [companyId, branchId, detectionIds]);

const correctionMap = new Map(
    localCorrections.rows.map(row => [
        String(row.detection_id),
        row
    ])
);

const confirmationMap = new Map(
    localConfirmations.rows.map(row => [
        String(row.detection_id),
        row
    ])
);

        // 10. Attach camera configuration
        const cameraMap = new Map(
            cameras.rows.map(camera => [
                camera.camera_id,
                camera
            ])
        );

        const data = detections.rows.map(row => {

    const camera = cameraMap.get(row.camera_id);

    const savedCorrection =
        correctionMap.get(String(row.id));

    const correction =
        savedCorrection?.camera_config_id === camera.id
            ? savedCorrection
            : null;

    const savedConfirmation =
        confirmationMap.get(String(row.id));

    const confirmation =
        savedConfirmation?.camera_config_id === camera.id
            ? savedConfirmation
            : null;

    return {

        ...row,

        original_plate: correction
            ? correction.original_plate
            : row.plate_number,

        corrected_plate:
            correction?.corrected_plate ?? null,

        plate_number:
            confirmation?.plate_number ??
            correction?.corrected_plate ??
            row.plate_number,

        is_corrected: Boolean(correction),

        correction_updated_at:
            correction?.updated_at ?? null,

        entry_confirmed: Boolean(confirmation),

        job_id: confirmation?.job_id ?? null,

        camera_name: camera.camera_name,

        configured_direction: camera.direction,

        is_test_detection:
            typeof row.tracking_id === "string" &&
            /^TEST_/i.test(row.tracking_id.trim())

    };
});

        return res.status(200).json({
            success: true,
            message: "Camera detections fetched successfully",
            company_id: companyId,
            branch_id: branchId,
            branch_name: branch.rows[0].name,
            status_filter: status,
            total: data.length,
            limit,
            data
        });

    } catch (error) {

        console.error(
            "[Camera Detections]",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch camera detections"
        });
    }
});

// GET /api/cameras/status
router.get("/status", async (req, res) => {

    try {

        const companyId = parseId(req.query.company_id);
        const branchId = parseId(req.query.branch_id);

        // 1. Validate company and branch
        if (!companyId || !branchId) {
            return res.status(400).json({
                success: false,
                message: "Valid company_id and branch_id are required"
            });
        }

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthenticated user"
            });
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        // 4. Validate admin or manager access
        const access = await pool.query(`

            SELECT 1

            FROM ${DB_SCHEMA}.member_roles mr

            JOIN ${DB_SCHEMA}.roles r
                ON r.company_id = mr.company_id
                AND r.id = mr.role_id

            JOIN ${DB_SCHEMA}.company_members cm
                ON cm.company_id = mr.company_id
                AND cm.user_id = mr.user_id

            WHERE mr.company_id = $1
                AND mr.user_id = $2
                AND mr.revoked_at IS NULL
                AND r.is_active = true
                AND cm.is_it_team = false
                AND r.key IN ('admin', 'manager')

                AND (
                    mr.branch_id IS NULL
                    OR mr.branch_id = $3
                )

            LIMIT 1

        `, [companyId, userId, branchId]);

        if (!access.rowCount) {
            return res.status(403).json({
                success: false,
                message: "Manager or admin access required for this branch"
            });
        }

        // 5. Validate active branch
        const branch = await pool.query(`

            SELECT id, name
            FROM ${DB_SCHEMA}.branches

            WHERE company_id = $1
                AND id = $2
                AND is_active = true

        `, [companyId, branchId]);

        if (!branch.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Active company branch not found"
            });
        }

        // 6. Fetch active camera configuration
        const cameras = await pool.query(`

            SELECT
                id,
                camera_id,
                camera_name,
                direction,
                is_active

            FROM ${DB_SCHEMA}.service_cameras

            WHERE company_id = $1
                AND branch_id = $2
                AND is_active = true

            ORDER BY id

        `, [companyId, branchId]);

        if (!cameras.rowCount) {

            return res.status(200).json({

                success: true,
                message: "No active cameras configured for this branch",

                company_id: companyId,
                branch_id: branchId,
                branch_name: branch.rows[0].name,

                total_cameras: 0,
                data: []

            });
        }

        const cameraIds = cameras.rows.map(
            camera => camera.camera_id
        );

        // 7. Fetch statistics from camera database
        let stats;

        try {

            stats = await cameraPool.query(`

                SELECT

                    configured.camera_id,

                    NOW() AS checked_at,

                    MAX(d.detected_at)
                        AS last_detection_at,

                    MAX(d.created_at)
                        AS last_record_created_at,

                    COUNT(d.id)::integer
                        AS total_detections,

                    (COUNT(d.id) FILTER (
                        WHERE d.status = 'confirmed'
                    ))::integer
                        AS confirmed_detections,

                    (COUNT(d.id) FILTER (
                        WHERE d.status = 'low_confidence'
                    ))::integer
                        AS low_confidence_detections,

                    (COUNT(d.id) FILTER (
                        WHERE d.status IS NULL
                    ))::integer
                        AS unclassified_detections,

                    (COUNT(d.id) FILTER (
                        WHERE LEFT(d.tracking_id, 5) = 'TEST_'
                    ))::integer
                        AS test_detections,

                    (COUNT(d.id) FILTER (
                        WHERE d.detected_at >=
                            NOW() - INTERVAL '24 hours'
                        AND d.detected_at <= NOW()
                    ))::integer
                        AS detections_last_24_hours,

                    (COUNT(d.id) FILTER (
                        WHERE d.detected_at >=
                            NOW() - INTERVAL '24 hours'
                        AND d.detected_at <= NOW()
                        AND LEFT(d.tracking_id, 5) = 'TEST_'
                    ))::integer
                        AS test_detections_last_24_hours

                FROM unnest($1::text[])
                    AS configured(camera_id)

                LEFT JOIN app_test.number_plate_detections d
                    ON d.camera_id = configured.camera_id

                GROUP BY configured.camera_id

            `, [cameraIds]);

        } catch (error) {

            console.error(
                "[Camera Status Database]",
                error.code
            );

            return res.status(503).json({
                success: false,
                message: "Camera detection database is unavailable"
            });
        }

        // 8. Map remote statistics
        const statisticsMap = new Map(
            stats.rows.map(row => [
                row.camera_id,
                row
            ])
        );

        // Proposed activity threshold
        const activityThresholdMinutes = 30;

        const data = cameras.rows.map(camera => {

            const statistics = statisticsMap.get(
                camera.camera_id
            );

            let minutesSinceDetection = null;
            let activityStatus = "no_detections";

            const checkedAt = statistics.checked_at;

            const lastDetection =
                statistics.last_detection_at;

            if (lastDetection) {

                const difference =
                    new Date(checkedAt).getTime() -
                    new Date(lastDetection).getTime();

                if (difference < 0) {

                    activityStatus = "timestamp_ahead";

                } else {

                    minutesSinceDetection =
                        Math.floor(difference / 60000);

                    activityStatus =
                        difference <=
                        activityThresholdMinutes * 60000

                            ? "recent_detection"

                            : "no_recent_detection";
                }
            }

            return {

                camera_config_id: camera.id,
                camera_id: camera.camera_id,
                camera_name: camera.camera_name,
                direction: camera.direction,
                is_active: camera.is_active,

                // Configuration and activity are not
                // proof of camera connectivity
                camera_online: null,
                connectivity_status: "unknown",

                activity_status: activityStatus,

                activity_threshold_minutes:
                    activityThresholdMinutes,

                last_detection_at: lastDetection,

                last_record_created_at:
                    statistics.last_record_created_at,

                minutes_since_last_detection:
                    minutesSinceDetection,

                statistics: {

                    total_detections:
                        statistics.total_detections,

                    confirmed_detections:
                        statistics.confirmed_detections,

                    low_confidence_detections:
                        statistics.low_confidence_detections,

                    unclassified_detections:
                        statistics.unclassified_detections,

                    test_detections:
                        statistics.test_detections,

                    detections_last_24_hours:
                        statistics.detections_last_24_hours,

                    test_detections_last_24_hours:
                        statistics.test_detections_last_24_hours
                },

                checked_at: checkedAt
            };
        });

        // 9. Return camera status
        return res.status(200).json({

            success: true,
            message: "Camera status fetched successfully",

            company_id: companyId,
            branch_id: branchId,
            branch_name: branch.rows[0].name,

            total_cameras: cameras.rowCount,

            data

        });

    } catch (error) {

        console.error(
            "[Camera Status]",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to fetch camera status"
        });
    }
});


function failCameraEntry(status, message) {

    throw Object.assign(
        new Error(message),
        { status }
    );
}

function parseDetectionId(value) {

    if (
        typeof value !== "string" ||
        !/^[1-9]\d{0,18}$/.test(value)
    ) {
        return null;
    }

    if (BigInt(value) > 9223372036854775807n) {
        return null;
    }

    return value;
}

// Same branch authorization used for
// existing service module operations
async function checkCameraEntryAccess(
    db,
    companyId,
    branchId,
    userId,
    adminOnly = false
) {
    const access = await db.query(`
        SELECT 1
        FROM ${DB_SCHEMA}.member_roles mr

        JOIN ${DB_SCHEMA}.roles r
            ON r.company_id = mr.company_id
            AND r.id = mr.role_id

        JOIN ${DB_SCHEMA}.company_members cm
            ON cm.company_id = mr.company_id
            AND cm.user_id = mr.user_id

        WHERE mr.company_id = $1
            AND mr.user_id = $2
            AND mr.revoked_at IS NULL
            AND r.is_active = true
            AND cm.is_it_team = false

            AND (
                r.key = 'admin'
                OR (
                    $4::boolean = false
                    AND r.key = 'manager'
                )
            )

            AND (
                mr.branch_id IS NULL
                OR mr.branch_id = $3
            )

        LIMIT 1

    `, [companyId, userId, branchId, adminOnly]);

    if (!access.rowCount) {
        failCameraEntry(
            403,
            adminOnly
                ? "Only this company's admin can correct number plates"
                : "Manager or admin access required for this branch"
        );
    }
}


function normalizeCameraPlate(value) {

    if (typeof value !== "string") {
        failCameraEntry(400, "Valid vehicle number is required");
    }

    const plate = value
        .trim()
        .replace(/[\s-]+/g, "")
        .toUpperCase();

    const standardPlate =
        /^[A-Z]{2}\d{1,2}[A-Z]{1,3}\d{1,4}$/;

    const bhPlate =
        /^\d{2}BH\d{4}[A-Z]{1,2}$/;

    if (
        !standardPlate.test(plate) &&
        !bhPlate.test(plate)
    ) {
        failCameraEntry(
            400,
            "Invalid or unsupported vehicle registration number"
        );
    }

    return plate;
}

async function lockCameraDetection(client, detectionId) {

    await client.query(`
        SELECT pg_advisory_xact_lock(
            hashtextextended(
                'service-camera-detection:' || $1::text,
                0
            )
        )
    `, [detectionId]);
}

// PATCH /api/cameras/detections/:id
router.patch("/detections/:id", async (req, res) => {

    let client;
    let transactionStarted = false;

    try {

        const companyId = parseId(req.body?.company_id);
        const branchId = parseId(req.body?.branch_id);
        const detectionId = parseDetectionId(req.params.id);

        // 1. Validate request
        if (!companyId || !branchId || !detectionId) {
            failCameraEntry(
                400,
                "Valid company_id, branch_id and detection ID are required"
            );
        }

        const correctedPlate = normalizeCameraPlate(
            req.body?.plate_number
        );

        // 2. Authenticate user
        const userId = req.session
            ? await resolveUserId(req)
            : null;

        if (!userId) {
            failCameraEntry(401, "Unauthenticated user");
        }

        // 3. Validate company access
        if (!(await assertCompanyAccess(
            req,
            res,
            companyId
        ))) {
            return;
        }

        // 4. Allow only admin
        await checkCameraEntryAccess(
            pool,
            companyId,
            branchId,
            userId,
            true
        );

        // 5. Fetch authorized active entry cameras
        const cameras = await pool.query(`
            SELECT sc.id, sc.camera_id
            FROM ${DB_SCHEMA}.service_cameras sc

            JOIN ${DB_SCHEMA}.branches b
                ON b.company_id = sc.company_id
                AND b.id = sc.branch_id

            WHERE sc.company_id = $1
                AND sc.branch_id = $2
                AND sc.is_active = true
                AND b.is_active = true
                AND sc.direction <> 'exit'

        `, [companyId, branchId]);

        if (!cameras.rowCount) {
            failCameraEntry(
                404,
                "No active entry cameras configured for this branch"
            );
        }

        const cameraIds = cameras.rows.map(
            camera => camera.camera_id
        );

        // 6. Read detection from remote database
        let detectionResult;

        try {

            detectionResult = await cameraPool.query(`
                SELECT
                    id,
                    camera_id,
                    plate_number,
                    status,
                    tracking_id,
                    detected_at,
                    NOW() AS checked_at

                FROM app_test.number_plate_detections

                WHERE id = $1::bigint
                    AND camera_id = ANY($2::text[])

                LIMIT 1

            `, [detectionId, cameraIds]);

        } catch (error) {

            console.error(
                "[Camera Correction Database]",
                error.code
            );

            failCameraEntry(
                503,
                "Camera detection database is unavailable"
            );
        }

        if (!detectionResult.rowCount) {
            failCameraEntry(
                404,
                "Camera detection not found for this branch"
            );
        }

        const detection = detectionResult.rows[0];

        // 7. Start local transaction
        client = await pool.connect();

        await client.query("BEGIN");
        transactionStarted = true;

        await lockCameraDetection(client, detectionId);

        await checkCameraEntryAccess(
            client,
            companyId,
            branchId,
            userId,
            true
        );

        // 8. Revalidate camera mapping
        const mappedCamera = await client.query(`
            SELECT sc.id

            FROM ${DB_SCHEMA}.service_cameras sc

            JOIN ${DB_SCHEMA}.branches b
                ON b.company_id = sc.company_id
                AND b.id = sc.branch_id

            WHERE sc.company_id = $1
                AND sc.branch_id = $2
                AND sc.camera_id = $3
                AND sc.is_active = true
                AND b.is_active = true
                AND sc.direction <> 'exit'

            FOR SHARE OF sc, b

        `, [
            companyId,
            branchId,
            detection.camera_id
        ]);

        if (!mappedCamera.rowCount) {
            failCameraEntry(
                409,
                "Camera configuration is no longer active"
            );
        }

        const cameraConfigId = mappedCamera.rows[0].id;

        // 9. Block correction after entry confirmation
        const existingConfirmation = await client.query(`
            SELECT id
            FROM ${DB_SCHEMA}.service_camera_entry_confirmations
            WHERE detection_id = $1::bigint

        `, [detectionId]);

        if (existingConfirmation.rowCount) {
            failCameraEntry(
                409,
                "Number plate cannot be modified after vehicle entry confirmation"
            );
        }

        // 10. Validate detection
        if (detection.status !== "confirmed") {
            failCameraEntry(
                409,
                "Only confirmed camera detections can be corrected"
            );
        }

        if (
            typeof detection.tracking_id !== "string" ||
            !detection.tracking_id.trim() ||
            /^TEST_/i.test(detection.tracking_id.trim())
        ) {
            failCameraEntry(
                409,
                "Test or unverified camera detections cannot be corrected"
            );
        }

        const detectionAge =
            new Date(detection.checked_at).getTime() -
            new Date(detection.detected_at).getTime();

        if (
            !Number.isFinite(detectionAge) ||
            detectionAge < 0 ||
            detectionAge > 30 * 60 * 1000
        ) {
            failCameraEntry(
                409,
                "Camera detection is expired or has an invalid timestamp"
            );
        }

        // 11. Save or update local correction
        const correction = await client.query(`
            INSERT INTO
                ${DB_SCHEMA}.service_camera_plate_corrections AS existing
            (
                company_id,
                branch_id,
                camera_config_id,
                detection_id,
                original_plate,
                corrected_plate,
                corrected_by
            )
            VALUES (
                $1, $2, $3, $4, $5, $6, $7
            )

            ON CONFLICT (detection_id)

            DO UPDATE SET
                corrected_plate = EXCLUDED.corrected_plate,
                corrected_by = EXCLUDED.corrected_by,
                updated_at = CURRENT_TIMESTAMP

            WHERE existing.company_id = EXCLUDED.company_id
                AND existing.branch_id = EXCLUDED.branch_id
                AND existing.camera_config_id =
                    EXCLUDED.camera_config_id

            RETURNING *

        `, [
            companyId,
            branchId,
            cameraConfigId,
            detectionId,
            detection.plate_number,
            correctedPlate,
            userId
        ]);

        if (!correction.rowCount) {
            failCameraEntry(
                409,
                "Detection belongs to a different camera configuration"
            );
        }

        await client.query("COMMIT");
        transactionStarted = false;

        return res.status(200).json({
            success: true,
            message: "Vehicle number plate corrected successfully",
            data: {
                ...correction.rows[0],
                plate_number: correction.rows[0].corrected_plate,
                is_corrected: true
            }
        });

    } catch (error) {

        if (client && transactionStarted) {
            await client.query("ROLLBACK")
                .catch(console.error);
        }

        if (!error.status) {
            console.error("[Camera Plate Correction]", error);
        }

        return res.status(error.status || 500).json({
            success: false,
            message: error.status
                ? error.message
                : "Failed to correct vehicle number plate"
        });

    } finally {

        client?.release();

    }
});

// POST /api/cameras/detections/:id/confirm-entry
router.post(
    "/detections/:id/confirm-entry",
    async (req, res) => {

        let client;
        let transactionStarted = false;

        try {

            const companyId = parseId(
                req.body?.company_id
            );

            const branchId = parseId(
                req.body?.branch_id
            );

            const detectionId = parseDetectionId(
                req.params.id
            );

            // 1. Validate request
            if (!companyId || !branchId || !detectionId) {

                failCameraEntry(
                    400,
                    "Valid company_id, branch_id and detection ID are required"
                );
            }

            if (req.body?.entry_confirmed !== true) {

                failCameraEntry(
                    400,
                    "Vehicle entry confirmation is required"
                );
            }

            // 2. Authenticate user
            const userId = req.session
                ? await resolveUserId(req)
                : null;

            if (!userId) {

                failCameraEntry(
                    401,
                    "Unauthenticated user"
                );
            }

            // 3. Validate company access
            if (!(await assertCompanyAccess(
                req,
                res,
                companyId
            ))) {
                return;
            }

            // 4. Validate role and branch scope
            await checkCameraEntryAccess(
                pool,
                companyId,
                branchId,
                userId
            );

            const branch = await pool.query(`

                SELECT id

                FROM ${DB_SCHEMA}.branches

                WHERE company_id = $1
                    AND id = $2
                    AND is_active = true

            `, [companyId, branchId]);

            if (!branch.rowCount) {

                failCameraEntry(
                    404,
                    "Active company branch not found"
                );
            }

            // 5. Fetch active mapped cameras
            const cameras = await pool.query(`

                SELECT id, camera_id, direction

                FROM ${DB_SCHEMA}.service_cameras

                WHERE company_id = $1
                    AND branch_id = $2
                    AND is_active = true

            `, [companyId, branchId]);

            if (!cameras.rowCount) {

                failCameraEntry(
                    404,
                    "No active cameras configured for this branch"
                );
            }

            const cameraIds = cameras.rows.map(
                camera => camera.camera_id
            );

            // 6. Fetch authorized remote detection
            let detectionResult;

            try {

                detectionResult = await cameraPool.query(`

                    SELECT
                        id,
                        camera_id,
                        plate_number,
                        status,
                        tracking_id,
                        detected_at,
                        NOW() AS checked_at

                    FROM app_test.number_plate_detections

                    WHERE id = $1::bigint
                        AND camera_id = ANY($2::text[])

                    LIMIT 1

                `, [detectionId, cameraIds]);

            } catch (error) {

                console.error(
                    "[Camera Entry Database]",
                    error.code
                );

                failCameraEntry(
                    503,
                    "Camera detection database is unavailable"
                );
            }

            if (!detectionResult.rowCount) {

                failCameraEntry(
                    404,
                    "Camera detection not found for this branch"
                );
            }

            const detection = detectionResult.rows[0];

            // 7. Validate detection status
            if (detection.status !== "confirmed") {

                failCameraEntry(
                    409,
                    "Only confirmed camera detections can be processed"
                );
            }

            // 8. Reject known test detections
            if (
                typeof detection.tracking_id !== "string" ||
                !detection.tracking_id.trim() ||
                /^TEST_/i.test(detection.tracking_id.trim())
            ) {

                failCameraEntry(
                    409,
                    "Test or unverified camera detections cannot create job cards"
                );
            }

            // 10. Reject old or future detections
            const detectionAge =
                new Date(detection.checked_at).getTime() -
                new Date(detection.detected_at).getTime();

            const maxAgeMilliseconds = 30 * 60 * 1000;

            if (
                !Number.isFinite(detectionAge) ||
                detectionAge < 0 ||
                detectionAge > maxAgeMilliseconds
            ) {

                failCameraEntry(
                    409,
                    "Camera detection is expired or has an invalid timestamp"
                );
            }

            // 11. Start local transaction
            client = await pool.connect();

            await client.query("BEGIN");

            transactionStarted = true;

            await lockCameraDetection(client, detectionId);

            // Revalidate access before writing
            await checkCameraEntryAccess(
                client,
                companyId,
                branchId,
                userId
            );

            // Lock valid camera and branch configuration
            const mappedCamera = await client.query(`

                SELECT
                    sc.id,
                    sc.direction

                FROM ${DB_SCHEMA}.service_cameras sc

                JOIN ${DB_SCHEMA}.branches b
                    ON b.company_id = sc.company_id
                    AND b.id = sc.branch_id

                WHERE sc.company_id = $1
                    AND sc.branch_id = $2
                    AND sc.camera_id = $3
                    AND sc.is_active = true
                    AND b.is_active = true

                FOR SHARE OF sc, b

            `, [
                companyId,
                branchId,
                detection.camera_id
            ]);

            if (!mappedCamera.rowCount) {

                failCameraEntry(
                    409,
                    "Camera configuration is no longer active"
                );
            }

            const camera = mappedCamera.rows[0];

            if (camera.direction === "exit") {

                failCameraEntry(
                    409,
                    "An exit-only camera cannot create a service entry"
                );
            }

            // 12. Prevent duplicate detection processing
            const existing = await client.query(`

                SELECT id

                FROM ${DB_SCHEMA}.service_camera_entry_confirmations

                WHERE detection_id = $1::bigint

                LIMIT 1

            `, [detectionId]);

            if (existing.rowCount) {

                failCameraEntry(
                    409,
                    "Camera detection has already been processed"
                );
            }

            const correctionResult = await client.query(`
    SELECT corrected_plate

    FROM ${DB_SCHEMA}.service_camera_plate_corrections

    WHERE detection_id = $1::bigint
        AND company_id = $2
        AND branch_id = $3
        AND camera_config_id = $4

    LIMIT 1

`, [
    detectionId,
    companyId,
    branchId,
    camera.id
]);

const plate = normalizeCameraPlate(
    correctionResult.rows[0]?.corrected_plate ??
    detection.plate_number
);

            // 13. Create job using shared service
            const job = await createServiceJobEntry(
                client,
                {
                    companyId,
                    branchId,
                    plate,
                    userId,
                    source: "camera",
                    detection
                }
            );

            // 14. Save camera confirmation reference
            const confirmation = await client.query(`

                INSERT INTO
                    ${DB_SCHEMA}.service_camera_entry_confirmations
                (
                    company_id,
                    branch_id,
                    camera_config_id,
                    detection_id,
                    plate_number,
                    job_id,
                    confirmed_by,
                    detected_at
                )

                VALUES (
                    $1, $2, $3, $4,
                    $5, $6, $7, $8
                )

                RETURNING *

            `, [
                companyId,
                branchId,
                camera.id,
                detectionId,
                plate,
                job.id,
                userId,
                detection.detected_at
            ]);

            // 15. Commit all local changes
            await client.query("COMMIT");

            transactionStarted = false;

            return res.status(201).json({

                success: true,

                message: "Camera entry confirmed and job card created successfully",

                data: {
                    job,
                    confirmation: confirmation.rows[0]
                }

            });

        } catch (error) {

            if (client && transactionStarted) {

                await client.query("ROLLBACK")
                    .catch(console.error);
            }

            // Protect against concurrent open jobs
            if (
                error.code === "23505" &&
                error.constraint === "job_cards_open_plate_uq"
            ) {

                return res.status(409).json({
                    success: false,
                    message: "An open job card already exists for this vehicle"
                });
            }

            // Protect against concurrent confirmations
            if (
                error.code === "23505" &&
                error.constraint ===
                    "service_camera_entry_confirmations_detection_id_unique"
            ) {

                return res.status(409).json({
                    success: false,
                    message: "Camera detection has already been processed"
                });
            }

            if (!error.status) {
                console.error(
                    "[Camera Entry Confirmation]",
                    error
                );
            }

            return res.status(error.status || 500).json({

                success: false,

                message: error.status
                    ? error.message
                    : "Failed to confirm camera entry"

            });

        } finally {

            client?.release();

        }
    }
);

export default router;