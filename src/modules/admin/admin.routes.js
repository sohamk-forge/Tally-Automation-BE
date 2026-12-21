import express from "express";

import {
    getClientsController,
    getClientDetailsController,
    getClientSyncHealthController,
    getOverallSyncHealthController
} from "./admin.controller.js";
import { saveClientConfigController, resolveSyncFailureController } from "./admin.write.controller.js";

export function createAdminRouter(requireAdmin) {
    if (typeof requireAdmin !== "function") {
        throw new Error("Admin middleware is required");
    }

    const router = express.Router();

    router.get("/me", requireAdmin, (req, res) =>
        res.json({ status: "success", data: { role: req.platformAdmin?.role ?? null } })
    );

    // Writes: Editors only (requirePlatformAdmin refuses support_viewer on anything but GET).
    router.put("/clients/:companyId/config", requireAdmin, saveClientConfigController);
    router.post("/clients/:companyId/sync-failures/resolve", requireAdmin, resolveSyncFailureController);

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