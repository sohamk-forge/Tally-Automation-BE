// Where a bank statement voucher's narration goes in Tally: at the bottom of the voucher,
// under a ledger line, both, or nowhere. No database here so the rules can be tested on
// their own; bankNarration.service.js loads and saves the choice.

export const VOUCHER_TYPES = ["payment", "receipt", "contra"];
const PLACES = ["bottom", "ledger", "both", "none"];
const LINES = ["party", "bank", "both"];
const DEFAULT = { place: "bottom", line: "party" };

export function normalizeSettings(saved) {
  const out = {};
  for (const type of VOUCHER_TYPES) {
    const s = saved?.[type] || {};
    out[type] = {
      place: PLACES.includes(s.place) ? s.place : DEFAULT.place,
      line: LINES.includes(s.line) ? s.line : DEFAULT.line
    };
  }
  return out;
}

// group: the voucher row, or all rows of a clubbed voucher (leader first).
// A club has one party line per row, in the same order, followed by the bank line.
// Only rows that came from an uploaded statement (file_name) follow the setting.
export function placeNarration({ settings, group, ledgers }) {
  const leader = group[0];
  const texts = group.map((v) => v.narration || "");
  const joined = group.length > 1 ? texts.filter(Boolean).join(" | ") : texts[0];
  const setting = settings?.[leader.voucher_type];

  if (!leader.file_name || !setting) return { narration: joined, ledgers };

  const bottom = setting.place === "bottom" || setting.place === "both";
  const under = setting.place === "ledger" || setting.place === "both";

  return {
    narration: bottom ? joined : "",
    ledgers: !under ? ledgers : ledgers.map((ledger, i) => {
      const isBank = ledger.ledger_name === leader.bank_ledger;
      if (setting.line !== "both" && setting.line !== (isBank ? "bank" : "party")) return ledger;
      const text = group.length > 1 && !isBank ? texts[i] : joined;
      return text ? { ...ledger, narration: text } : ledger;
    })
  };
}
