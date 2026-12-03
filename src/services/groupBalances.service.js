// Group balances for the dashboard (Debtors, Creditors, Stock-in-Hand, Sales, Purchase)
// in ONE Tally request. Previously the /payable-debtors route sent 5-6 requests in a row.
//
// Matching rules are the same as the old per-group requests, so the stored rows are identical:
//   - Sundry Debtors / Sundry Creditors: by exact group name.
//   - Stock-in-Hand: by name "Stock-in-Hand", else by name "Stock in Hand" (companies spell it both ways).
//   - Sales Accounts / Purchase Accounts: by Tally's built-in ReservedName, so a user-made
//     "Sales Account" duplicate is not picked up.
// group_name is stored as the same fixed label the old code stored.

import { XMLParser } from "fast-xml-parser";
import { escapeXml } from "../utils/xml.js";
import { parseTallyAmount } from "../utils/tallyAmount.js";

export const GROUP_TARGETS = [
  { key: "debtors",   label: "Sundry Debtors",    names: ["Sundry Debtors"] },
  { key: "creditors", label: "Sundry Creditors",  names: ["Sundry Creditors"] },
  { key: "stock",     label: null,                names: ["Stock-in-Hand", "Stock in Hand"] },
  { key: "sales",     label: "Sales Accounts",    reserved: "Sales Accounts" },
  { key: "purchase",  label: "Purchase Accounts", reserved: "Purchase Accounts" },
];

const tdlString = (s) => `"${String(s).replace(/"/g, "")}"`;

export const getDashboardGroupBalancesXML = (company) => {
  const conditions = [];
  for (const t of GROUP_TARGETS) {
    for (const n of t.names || []) conditions.push(`$$IsEqual:$Name:${tdlString(n)}`);
    if (t.reserved) conditions.push(`$$IsEqual:$ReservedName:${tdlString(t.reserved)}`);
  }
  return `
<ENVELOPE>
 <HEADER>
  <VERSION>1</VERSION>
  <TALLYREQUEST>Export</TALLYREQUEST>
  <TYPE>Collection</TYPE>
  <ID>DashboardGroupBalances</ID>
 </HEADER>
 <BODY>
  <DESC>
   <STATICVARIABLES>
    <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
    <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   </STATICVARIABLES>
   <TDL>
    <TDLMESSAGE>
     <SYSTEM TYPE="Formulae" NAME="DashboardGroupFilter">
      ${conditions.join(" OR ")}
     </SYSTEM>
     <COLLECTION NAME="DashboardGroupBalances">
      <TYPE>Group</TYPE>
      <FILTERS>DashboardGroupFilter</FILTERS>
      <FETCH>Name</FETCH>
      <FETCH>ReservedName</FETCH>
      <FETCH>Parent</FETCH>
      <FETCH>OpeningBalance</FETCH>
      <FETCH>ClosingBalance</FETCH>
      <FETCH>GUID</FETCH>
      <FETCH>MasterID</FETCH>
      <FETCH>AlterID</FETCH>
     </COLLECTION>
    </TDLMESSAGE>
   </TDL>
  </DESC>
 </BODY>
</ENVELOPE>
  `;
};

// Attributes are kept here (the shared parser drops them): Tally puts the group's
// name, and often its reserved name, on <GROUP NAME=".." RESERVEDNAME="..">.
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });

const text = (v) => {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return text(v["#text"] ?? "");
  return String(v).replace(/\s+/g, " ").trim();
};
const same = (a, b) => text(a).toLowerCase() === text(b).toLowerCase() && text(a) !== "";

const nameOf = (g) => text(g?.["@_NAME"]) || text(g?.NAME);
const reservedOf = (g) => text(g?.["@_RESERVEDNAME"]) || text(g?.RESERVEDNAME);

export function parseDashboardGroups(responseXML) {
  const parsed = parser.parse(responseXML || "");
  const raw = parsed?.ENVELOPE?.BODY?.DATA?.COLLECTION?.GROUP;
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

const empty = (label) => ({
  // Tally returned nothing for this group: the caller skips the write so the
  // existing row is left alone (see upsertGroup in /payable-debtors).
  hasData: false, guid: null, masterId: null, alterId: null,
  group_name: label, parent_group: null, opening_balance: 0, closing_balance: 0,
});

const toRow = (g, label) => ({
  hasData: true,
  guid: text(g?.GUID) || null,
  masterId: text(g?.MASTERID) || null,
  alterId: text(g?.ALTERID) || null,
  group_name: label,
  parent_group: text(g?.PARENT) || null,
  opening_balance: parseTallyAmount(g?.OPENINGBALANCE),
  closing_balance: parseTallyAmount(g?.CLOSINGBALANCE),
});

// Returns { debtors, creditors, stock, sales, purchase }, each shaped like the old route's rows.
export function pickGroupBalances(groups) {
  const out = {};
  for (const t of GROUP_TARGETS) {
    let found = null, label = t.label;
    if (t.names) {
      for (const n of t.names) {
        found = groups.find((g) => same(nameOf(g), n));
        if (found) { label = t.label || n; break; }
      }
      if (!found) label = t.label || t.names[t.names.length - 1];
    } else {
      const matches = groups.filter((g) => same(reservedOf(g), t.reserved));
      // Same tie-break as before if Tally ever returns two: the one with a balance.
      found = matches.find((g) => parseTallyAmount(g?.CLOSINGBALANCE) !== 0) || matches[0] || null;
    }
    out[t.key] = found ? toRow(found, label) : empty(label);
  }
  return out;
}
