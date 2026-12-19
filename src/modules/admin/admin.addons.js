import pool from "../../db/index.js";
import { DB_SCHEMA } from "../../config/db.js";
import {
    getEnabledFeatureKeys
} from "../../utils/featureFlags.js";

export async function getClientAddons(companyId) {
    const [featureResult, enabledKeys] = await Promise.all([
        pool.query(`
            SELECT feature_key, enabled, updated_at
            FROM ${DB_SCHEMA}.company_feature_flags
            WHERE company_id = $1
            ORDER BY feature_key
        `, [companyId]),

        getEnabledFeatureKeys(companyId)
    ]);

    const enabledSet = new Set(enabledKeys);

    const featureMap = new Map(
        featureResult.rows.map(row => [
            row.feature_key,
            row
        ])
    );

    const allKeys = new Set([
        ...featureMap.keys(),
        ...enabledKeys
    ]);

    return [...allKeys].sort().map(featureKey => ({
        featureKey,
        enabled: enabledSet.has(featureKey),
        updatedAt:
            featureMap.get(featureKey)?.updated_at ?? null
    }));
}