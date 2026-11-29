import { describe, it, expect } from "vitest";
import {
  getOutstandingBillsXML,
  getLedgerDetailsXML,
  getLedgerVouchersXML,
} from "../../src/services/xmlBuilder.js";

describe("getOutstandingBillsXML", () => {
  it("requests Bill objects under the given ledger, escaping the name", () => {
    const xml = getOutstandingBillsXML("Acme", "ABC & Co");
    expect(xml).toContain("<TYPE>Bill</TYPE>");
    expect(xml).toContain("CLOSINGBALANCE");
    expect(xml).toContain("ABC &amp; Co");
    expect(xml).not.toContain("ABC & Co");
    expect(xml).toMatch(/<CHILDOF>ABC &amp; Co<\/CHILDOF>/);
    for (const f of ["NAME", "PARENT", "BILLDATE", "BILLDUE", "OPENINGBALANCE"]) {
      expect(xml).toContain(f);
    }
  });

  it("filters to Sundry Debtors parents when no ledger is given", () => {
    const xml = getOutstandingBillsXML("Acme");
    expect(xml).not.toContain("<CHILDOF>");
    expect(xml).toContain("Sundry Debtors");
    expect(xml).toContain("<FILTERS>");
  });

  it("escapes the company name", () => {
    expect(getOutstandingBillsXML("A&B Ltd", "X")).toContain("A&amp;B Ltd");
  });
});

describe("getLedgerDetailsXML", () => {
  it("fetches ISBILLWISEON", () => {
    expect(getLedgerDetailsXML("Acme", "Cash")).toContain("ISBILLWISEON");
  });
});

describe("voucher collection", () => {
  it("fetches nested bill allocations", () => {
    expect(getLedgerVouchersXML("Acme", "20260401", "20260430")).toContain(
      "ALLLEDGERENTRIES.BILLALLOCATIONS.LIST",
    );
  });
});
