const DB_SCHEMA = "app_test";

export async function createServiceJobEntry(
    client,
    {
        companyId,
        branchId,
        plate,
        userId,
        source = "manual",
        detection = null
    }
) {

    // 1. Fetch registered vehicle information
    const vehicleResult = await client.query(`

        SELECT
            sv.id AS service_vehicle_id,
            c.id AS customer_id,
            vm.id AS model_id,

            CASE
                WHEN sv.customer_id IS NULL
                    THEN sv.customer_name
                ELSE c.name
            END AS customer_name,

            CASE
                WHEN sv.model_id IS NULL
                    THEN sv.vehicle_model_name
                ELSE vm.name
            END AS vehicle_model_name

        FROM ${DB_SCHEMA}.service_vehicles sv

        LEFT JOIN ${DB_SCHEMA}.customers c
            ON c.id = sv.customer_id
            AND c.company_id = sv.company_id
            AND c.branch_id = sv.branch_id

        LEFT JOIN ${DB_SCHEMA}.vehicle_models vm
            ON vm.id = sv.model_id
            AND vm.company_id = sv.company_id

        WHERE sv.company_id = $1
            AND sv.branch_id = $2
            AND sv.plate = $3

        LIMIT 1
        FOR SHARE OF sv

    `, [companyId, branchId, plate]);

    const vehicle = vehicleResult.rows[0] || null;

    // 2. Create service job card
    const created = await client.query(`

        INSERT INTO ${DB_SCHEMA}.job_cards (
            company_id,
            branch_id,
            plate,
            status,
            service_vehicle_id,
            customer_id,
            model_id,
            customer_name,
            vehicle_model_name
        )

        VALUES (
            $1, $2, $3,
            'WAITING_ADVISOR',
            $4, $5, $6, $7, $8
        )

        RETURNING *

    `, [
        companyId,
        branchId,
        plate,
        vehicle?.service_vehicle_id ?? null,
        vehicle?.customer_id ?? null,
        vehicle?.model_id ?? null,
        vehicle?.customer_name ?? null,
        vehicle?.vehicle_model_name ?? null
    ]);

    const job = created.rows[0];

    // 3. Prepare job event metadata
    const metadata = {
        source,
        plate,
        vehicle_registered: vehicle !== null,
        service_vehicle_id: job.service_vehicle_id,
        customer_id: job.customer_id,
        model_id: job.model_id,
        customer_name: job.customer_name,
        vehicle_model_name: job.vehicle_model_name
    };

    if (detection) {

        metadata.camera_id = detection.camera_id;
        metadata.detection_id = String(detection.id);
        metadata.detected_at = detection.detected_at;
        metadata.tracking_id = detection.tracking_id;

    }

    // 4. Create job event
    await client.query(`

        INSERT INTO ${DB_SCHEMA}.job_events (
            company_id,
            job_id,
            event_type,
            from_status,
            to_status,
            user_id,
            metadata
        )

        VALUES (
            $1,
            $2,
            'vehicle_entry',
            NULL,
            'WAITING_ADVISOR',
            $3,
            $4::jsonb
        )

    `, [
        companyId,
        job.id,
        userId,
        JSON.stringify(metadata)
    ]);

    return job;
}