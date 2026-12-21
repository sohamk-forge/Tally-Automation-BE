import express from "express";

import {
    getClientsController,
    getClientDetailsController,
    getClientSyncHealthController,
    getOverallSyncHealthController
} from "./admin.controller.js";

export function createAdminRouter(requireAdmin) {
    if (typeof requireAdmin !== "function") {
        throw new Error("Admin middleware is required");
    }

    const router = express.Router();

    // API 1 — Client list
    router.get(
        "/clients",
        requireAdmin,
        getClientsController
    );

    // API 2 — Client details
    router.get(
        "/clients/:companyId",
        requireAdmin,
        getClientDetailsController
    );

    // API 3 — Client sync health
    router.get(
        "/clients/:companyId/sync-health",
        requireAdmin,
        getClientSyncHealthController
    );

    // API 4 — Overall sync health
    router.get(
        "/sync-health",
        requireAdmin,
        getOverallSyncHealthController
    );

    return router;
}