import { describe, it, expect } from "vitest";
import {
  getDashboardGroupBalancesXML,
  parseDashboardGroups,
  pickGroupBalances,
} from "../../src/services/groupBalances.service.js";

const wrap = (groups) => `<ENVELOPE><BODY><DATA><COLLECTION>${groups}</COLLECTION></DATA></BODY></ENVELOPE>`;
const grp = (name, reserved, closing, extra = "") =>
  `<GROUP NAME="${name}" RESERVEDNAME="${reserved}"><PARENT>&#4; Primary</PARENT>` +
  `<OPENINGBALANCE>0</OPENINGBALANCE><CLOSINGBALANCE>${closing}</CLOSINGBALANCE>` +
  `<GUID>guid-${name}</GUID><MASTERID>1</MASTERID><ALTERID>2</ALTERID>${extra}</GROUP>`;

const pick = (xml) => pickGroupBalances(parseDashboardGroups(xml));

describe("dashboard group balances (one request)", () => {
  it("asks Tally for all five groups in one collection, escaping the company name", () => {
    const xml = getDashboardGroupBalancesXML("A & B Traders");
    expect(xml).toContain("<SVCURRENTCOMPANY>A &amp; B Traders</SVCURRENTCOMPANY>");
    expect(xml).toContain('$$IsEqual:$Name:"Sundry Debtors"');
    expect(xml).toContain('$$IsEqual:$Name:"Sundry Creditors"');
    expect(xml).toContain('$$IsEqual:$Name:"Stock-in-Hand"');
    expect(xml).toContain('$$IsEqual:$Name:"Stock in Hand"');
    expect(xml).toContain('$$IsEqual:$ReservedName:"Sales Accounts"');
    expect(xml).toContain('$$IsEqual:$ReservedName:"Purchase Accounts"');
  });

  it("maps each group to the same label and balances the old requests stored", () => {
    const out = pick(wrap(
      grp("Sundry Debtors", "Sundry Debtors", "-1,23,456.00") +
      grp("Sundry Creditors", "Sundry Creditors", "5000") +
      grp("Stock-in-Hand", "Stock-in-Hand", "-750") +
      grp("Sales Accounts", "Sales Accounts", "90000") +
      grp("Purchase Accounts", "Purchase Accounts", "-40000")
    ));
    expect(out.debtors).toMatchObject({ hasData: true, group_name: "Sundry Debtors", closing_balance: -123456, guid: "guid-Sundry Debtors" });
    expect(out.creditors).toMatchObject({ group_name: "Sundry Creditors", closing_balance: 5000 });
    expect(out.stock).toMatchObject({ group_name: "Stock-in-Hand", closing_balance: -750 });
    expect(out.sales).toMatchObject({ group_name: "Sales Accounts", closing_balance: 90000 });
    expect(out.purchase).toMatchObject({ group_name: "Purchase Accounts", closing_balance: -40000 });
  });

  it("falls back to the 'Stock in Hand' spelling and stores that label", () => {
    const out = pick(wrap(grp("Stock in Hand", "Stock-in-Hand", "-10")));
    expect(out.stock).toMatchObject({ hasData: true, group_name: "Stock in Hand", closing_balance: -10 });
  });

  it("matches Sales/Purchase only by reserved name, ignoring a user-made look-alike", () => {
    const out = pick(wrap(
      grp("Sales Account", "", "1") +
      grp("Sales Accounts", "Sales Accounts", "500")
    ));
    expect(out.sales).toMatchObject({ hasData: true, closing_balance: 500 });
  });

  it("finds a renamed built-in Sales group by its reserved name (as before)", () => {
    const out = pick(wrap(grp("Sales A/c", "Sales Accounts", "42")));
    expect(out.sales).toMatchObject({ hasData: true, group_name: "Sales Accounts", closing_balance: 42 });
  });

  it("marks groups Tally did not return as having no data, so their rows are not overwritten", () => {
    const out = pick(wrap(grp("Sundry Debtors", "Sundry Debtors", "1")));
    expect(out.debtors.hasData).toBe(true);
    for (const k of ["creditors", "stock", "sales", "purchase"]) expect(out[k].hasData).toBe(false);
  });

  it("handles an empty or failed response", () => {
    const out = pick("");
    expect(Object.values(out).every((g) => g.hasData === false)).toBe(true);
  });

  it("handles a single group (not an array) and a missing GUID", () => {
    const xml = wrap(`<GROUP NAME="Sundry Creditors"><CLOSINGBALANCE>7</CLOSINGBALANCE></GROUP>`);
    const out = pick(xml);
    expect(out.creditors).toMatchObject({ hasData: true, guid: null, closing_balance: 7 });
  });
});
