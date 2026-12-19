import { syncOverviewQuerySchema } from "./admin.schema.js";
import { getOverallSyncHealth } from "./admin.service.js";
import { clientSyncHealthQuerySchema } from "./admin.schema.js";
import { getClientSyncHealth } from "./admin.service.js";
import {
    clientListQuerySchema,
    clientDetailsParamsSchema,
    clientDetailsQuerySchema
} from "./admin.schema.js";

import {
    listClients,
    getClient
} from "./admin.service.js";

// API 1 controller
export async function getClientsController(
    req, res, next, fetchClients = listClients
) {
    try {
        const validation = clientListQuerySchema.safeParse(
            req.query
        );

        if (!validation.success) {
            return res.status(400).json({
                status: "error",
                message: "Invalid query parameters"
            });
        }

        const data = await fetchClients(validation.data);

        return res.status(200).json({
            status: "success",
            data
        });

    } catch (error) {
        console.error("ADMIN CLIENTS ERROR:", error.message);

        return res.status(500).json({
            status: "error",
            message: "Failed to retrieve clients"
        });
    }
}

// API 2 controller
export async function getClientDetailsController(
    req, res, next, fetchClient = getClient
) {
    try {
        const params = clientDetailsParamsSchema.safeParse(
            req.params
        );

        const query = clientDetailsQuerySchema.safeParse(
            req.query
        );

        if (!params.success || !query.success) {
            return res.status(400).json({
                status: "error",
                message: "Invalid company ID or query parameters"
            });
        }

        const data = await fetchClient(
            params.data.companyId,
            query.data.auditCursor ?? null
        );

        if (!data) {
            return res.status(404).json({
                status: "error",
                message: "Company not found"
            });
        }

        return res.status(200).json({
            status: "success",
            data
        });

    } catch (error) {
        console.error(
            "ADMIN CLIENT DETAILS ERROR:",
            error.message
        );

        return res.status(500).json({
            status: "error",
            message: "Failed to retrieve client details"
        });
    }
}
export async function getClientSyncHealthController(
    req,
    res,
    next,
    fetchSyncHealth = getClientSyncHealth
) {
    try {
        const params = clientDetailsParamsSchema.safeParse(
            req.params
        );

        const query = clientSyncHealthQuerySchema.safeParse(
            req.query
        );

        if (!params.success || !query.success) {
            return res.status(400).json({
                status: "error",
                message: "Invalid company ID or query parameters"
            });
        }

        const data = await fetchSyncHealth(
            params.data.companyId,
            query.data.limit
        );

        if (!data) {
            return res.status(404).json({
                status: "error",
                message: "Company not found"
            });
        }

        return res.status(200).json({
            status: "success",
            data
        });

    } catch (error) {
        console.error("ADMIN SYNC HEALTH ERROR:", error.message);

        return res.status(500).json({
            status: "error",
            message: "Failed to retrieve client sync health"
        });
    }
}

export async function getOverallSyncHealthController(
    req,
    res,
    next,
    fetchOverview = getOverallSyncHealth
) {
    try {
        const validation =
            syncOverviewQuerySchema.safeParse(req.query);

        if (!validation.success) {
            return res.status(400).json({
                status: "error",
                message: "Invalid query parameters"
            });
        }

        const data = await fetchOverview(validation.data);

        return res.status(200).json({
            status: "success",
            data
        });

    } catch (error) {
        console.error(
            "ADMIN SYNC OVERVIEW ERROR:",
            error.message
        );

        return res.status(500).json({
            status: "error",
            message: "Failed to retrieve overall sync health"
        });
    }
}