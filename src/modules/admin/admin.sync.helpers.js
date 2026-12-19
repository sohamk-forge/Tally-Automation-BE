import { SYNC_STEP_COUNT } from "../../config/syncSteps.js";

export const SYNC_STEPS = Object.freeze([
    "COMPANY DETAILS",
    "ALL LEDGERS",
    "BANK ACCOUNTS",
    "STOCK GROUP GST DETAILS",
    "STOCK GROUP SUMMARY",
    "UNITS",
    "GODOWNS",
    "PURCHASE/SALES LEDGERS",
    "PAYABLE/DEBTORS",
    "PARENT GROUPS",
    "PROFIT & LOSS",
    "PROFIT & LOSS SUMMARY",
    "VOUCHERS",
    "SALES INVOICE DELIVERY DETAILS"
]);

if (SYNC_STEPS.length !== SYNC_STEP_COUNT) {
    throw new Error("Admin sync step count mismatch");
}

export function classifyCause(errorMessage) {
    if (!errorMessage) return null;

    const message = String(errorMessage).toLowerCase();

    if (/licen[cs]e|subscription expired|licensing/.test(message)) {
        return "lic";
    }

    if (/not claiming|not picking up|did not pick up|never came online|connector.*offline|connector.*claim|connector.*not connected|connector.*not running/.test(message)) {
        return "conn";
    }

    if (/tally.*refused|tally.*not reachable|tally.*unreachable|tally.*not running|tally.*not connected|econnrefused|connection refused/.test(message)) {
        return "tally";
    }

    if (/timeout|timed out|etimedout|stalled|worker restarted/.test(message)) {
        return "time";
    }

    return "data";
}

export function parseSteps(rawResponse) {
    let results = [];

    try {
        results = typeof rawResponse === "string"
            ? JSON.parse(rawResponse)
            : rawResponse;

        if (!Array.isArray(results)) {
            results = [];
        }
    } catch {
        results = [];
    }

    const stepMap = new Map();

    for (const result of results) {
        if (typeof result?.step !== "string") continue;

        stepMap.set(
            result.step.trim().toUpperCase(),
            result.status
        );
    }

    return SYNC_STEPS.map(step => {
        const status = stepMap.get(step);

        return {
            step,
            status:
                status === "success" ? "ok" :
                status === "failed" ? "fail" :
                "skip"
        };
    });
}