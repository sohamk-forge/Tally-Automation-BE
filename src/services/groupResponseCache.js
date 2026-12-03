// The full sync asks Tally for the company's group list twice with the identical
// request (getParentGroupsXML): ALL LEDGERS uses it to work out each ledger's primary
// group, and PARENT GROUPS a minute or two later saves the list. ALL LEDGERS keeps
// Tally's answer here, and PARENT GROUPS takes it instead of asking again.
//
// In-memory is enough: the backend runs as one process (see ecosystem.config.cjs).
// If the entry is missing or too old (server restarted, ALL LEDGERS failed, a manual
// PARENT GROUPS call), the caller simply asks Tally as before.

const MAX_AGE_MS = 10 * 60 * 1000;
const cache = new Map();

export function rememberGroupResponse(companyId, responseXML, now = Date.now()) {
  if (!companyId || typeof responseXML !== "string" || !responseXML) return;
  cache.set(String(companyId), { responseXML, at: now });
}

// Single use: the entry is removed when taken, so the next sync always starts fresh.
export function takeGroupResponse(companyId, now = Date.now()) {
  const key = String(companyId);
  const entry = cache.get(key);
  cache.delete(key);
  if (!entry || now - entry.at > MAX_AGE_MS) return null;
  return entry.responseXML;
}
