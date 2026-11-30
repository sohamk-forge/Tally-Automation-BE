// =========================================
// src/services/tallyLicence.service.js
//
// Asks the connector's TallyPrime whether it has an active licence ($$LicenseInfo) and remembers
// the answer on that connector's API key. It is asked only when something real
// happens: a sync starts (manual sync, or the first sync a pairing starts) and when a connector is
// paired. No timer, no polling.
//
//   true  = licensed          false = Educational mode (no active licence)
//   null  = could not tell (Tally closed, no usable answer) - shown as "unknown", never "inactive"
//
// IsLicensedMode alone is not enough: a TallyPrime that uses a multi-user licence from another
// computer on the network (a licence server) can answer IsLicensedMode = No while it is fully
// licensed. So when IsLicensedMode is not Yes we also ask IsEducationalMode, and only Educational
// mode = Yes refuses a sync.
// =========================================

import pool from "../db/index.js";
import { DB_SCHEMA } from "../config/db.js";
import { sendToTallyViaConnector, CONNECTOR_NOT_PICKING_UP_CODE } from "./connectorSync.service.js";
import { resolveConnectorForCompany } from "./connectorOwner.service.js";

const licenceXml = (param) =>
  `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>EXPORT</TALLYREQUEST><TYPE>FUNCTION</TYPE><ID>$$LicenseInfo</ID></HEADER><BODY><DESC><FUNCPARAMLIST><PARAM>${param}</PARAM></FUNCPARAMLIST></DESC></BODY></ENVELOPE>`;

// Shown to the user when a sync is refused because the licence is not active. The sync cooldown also
// recognises this exact text: a sync that did no work for this reason must not start the 5-minute wait.
export const LICENCE_INACTIVE_MESSAGE =
  "TallyPrime licence is not active (Educational mode). Activate the licence on the Tally computer, then sync again.";

// Tally answers: <STATUS>1</STATUS> ... <RESULT TYPE="Logical">Yes</RESULT>
export function parseLicenceReply(xml) {
  const body = String(xml || "");
  if (!/<STATUS>\s*1\s*<\/STATUS>/.test(body)) return null;

  const answer = body.match(/<RESULT[^>]*>\s*([^<]*?)\s*<\/RESULT>/i)?.[1]?.toLowerCase();
  if (answer === "yes" || answer === "1" || answer === "true") return true;
  if (answer === "no" || answer === "0" || answer === "false") return false;
  return null;
}

// Combines the two answers (each true / false / null):
//   licensed mode Yes            -> licensed
//   Educational mode Yes         -> not licensed
//   Educational mode No          -> licensed (e.g. a multi-user licence used over the network)
//   Educational mode unknown     -> fall back to the licensed-mode answer
export function decideLicensed(licensedMode, educationalMode) {
  if (licensedMode === true) return true;
  if (educationalMode === true) return false;
  if (educationalMode === false) return true;
  return licensedMode;
}

// One $$LicenseInfo question. Rethrows only when the connector is not picking up requests at all.
async function askLicence(companyId, userId, param) {
  try {
    const reply = await sendToTallyViaConnector(companyId, licenceXml(param), "sync", userId);
    return parseLicenceReply(reply);
  } catch (err) {
    if (String(err.message).includes(CONNECTOR_NOT_PICKING_UP_CODE)) throw err;
    console.log(`Tally licence check (${param}) for company ${companyId}: no answer (${err.message})`);
    return null;
  }
}

// Never throws, except when the connector is not picking up requests at all: callers that want to
// stop on that (the sync worker) can see it, callers that don't (pairing) just ignore the rejection.
export async function recordTallyLicence(companyId, userId) {
  if (!companyId || !userId) {
    // Never skip silently: a skipped check would let an unlicensed Tally sync through.
    console.warn(`Tally licence check skipped: missing ${!companyId ? "companyId" : "userId"} (companyId=${companyId}, userId=${userId})`);
    return null;
  }

  const licensedMode = await askLicence(companyId, userId, "IsLicensedMode");
  // Only worth a second round trip when the first answer was not a plain Yes.
  const educationalMode = licensedMode === true
    ? null
    : await askLicence(companyId, userId, "IsEducationalMode");
  const licensed = decideLicensed(licensedMode, educationalMode);

  try {
    const connector = await resolveConnectorForCompany(companyId, userId);
    if (connector?.api_key_id) {
      await pool.query(
        `
        UPDATE ${DB_SCHEMA}.connector_api_keys
        SET tally_licensed = $2, tally_licence_checked_at = NOW()
        WHERE id = $1
        `,
        [connector.api_key_id, licensed]
      );
    }
  } catch (err) {
    console.error("Could not save the Tally licence status:", err.message);
  }

  console.log(
    `Tally licence for company ${companyId}: ${licensed === null ? "unknown" : licensed ? "active" : "NOT active (Educational mode)"}` +
    ` (IsLicensedMode=${licensedMode}, IsEducationalMode=${educationalMode})`
  );
  return licensed;
}
