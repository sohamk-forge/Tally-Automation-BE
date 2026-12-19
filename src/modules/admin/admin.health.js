export function computeClientHealth({
    connector,
    tally,
    lastSyncFailed = false,
    hasOldPendingJobs = false
}) {
    if (connector === "offline") {
        return "bad";
    }

    if (
        tally === "not_reachable" ||
        lastSyncFailed ||
        hasOldPendingJobs
    ) {
        return "warn";
    }

    return "ok";
}