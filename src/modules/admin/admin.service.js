import { getSyncOverview } from "./admin.sync.overview.js";
import {
    getRecentSyncs,
    getOpenFailure,
    getStuckJobs,
    getCooldownEndsAt
} from "./admin.sync.js";
import {
    getClients,
    getClientDetails
} from "./admin.repository.js";

import { computeClientHealth } from "./admin.health.js";
import { getClientPagePermissions } from "./admin.permissions.js";
import { getClientAddons } from "./admin.addons.js";
import { getClientAudit } from "./admin.audit.js";

// API 1 - List clients
export async function listClients(query) {
    const result = await getClients(query);

    const items = result.items.map(client => ({
        id: client.id,
        name: client.name,

        health: computeClientHealth({
            connector: client.connector,
            tally: client.tally,
            lastSyncFailed: client.lastSyncFailed,
            hasOldPendingJobs: client.hasOldPendingJobs
        }),

        plan: null,
        connector: client.connector,
        tally: client.tally,
        lastSyncAt: client.lastSyncAt,
        pendingJobs: client.pendingJobs,
        seatsUsed: client.seatsUsed
    }));

    return {
        total: result.total,
        items
    };
}

// API 2 - Single client details
export async function getClient(companyId, auditCursor = null) {
    const header = await getClientDetails(companyId);

    if (!header) {
        return null;
    }

    const [pages, addons, audit] = await Promise.all([
        getClientPagePermissions(companyId),
        getClientAddons(companyId),
        getClientAudit(companyId, auditCursor)
    ]);

    return {
        header,
        pages,
        addons,
        audit,
        plan: null,
        switches: null,
        limits: null,
        alerts: null,
        licence: null
    };
}
export async function getClientSyncHealth(companyId, limit = 10) {
    const company = await getClientDetails(companyId);

    if (!company) {
        return null;
    }

    const [
        recentSyncs,
        openFailure,
        stuckJobs,
        cooldownEndsAt
    ] = await Promise.all([
        getRecentSyncs(companyId, limit),
        getOpenFailure(companyId),
        getStuckJobs(companyId),
        getCooldownEndsAt(companyId)
    ]);

    return {
        recentSyncs,
        openFailure,
        stuckJobs,
        cooldownEndsAt
    };
}

export async function getOverallSyncHealth(query) {
    return getSyncOverview(query);
}