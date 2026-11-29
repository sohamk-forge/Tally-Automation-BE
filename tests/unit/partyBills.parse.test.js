import { describe, it, expect } from "vitest";
import { parseBillsResponse, BILL_TEXT_TAGS } from "../../src/services/partyBills.service.js";
import { parseXMLKeepText } from "../../src/services/parser.js";

const wrap = (bill) => ({ ENVELOPE: { BODY: { DATA: { COLLECTION: { BILL: bill } } } } });

const bill = (over = {}) => ({
  NAME: "INV-1",
  PARENT: "ABC Traders",
  BILLDATE: "20260415",
  BILLDUE: "20260515",
  OPENINGBALANCE: "-5000.00",
  CLOSINGBALANCE: "-2000.00",
  ...over,
});

describe("parseBillsResponse", () => {
  it("returns one row per bill for an array", () => {
    const rows = parseBillsResponse(wrap([bill(), bill({ NAME: "INV-2" })]));
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.bill_name)).toEqual(["INV-1", "INV-2"]);
  });

  it("handles a single bill object", () => {
    const rows = parseBillsResponse(wrap(bill()));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      party_ledger_name: "ABC Traders",
      bill_name: "INV-1",
      bill_date: "2026-04-15",
      due_date: "2026-05-15",
      opening_amount: 5000,
      pending_amount: 2000,
    });
  });

  it("uses the absolute closing balance as pending amount", () => {
    expect(parseBillsResponse(wrap(bill({ CLOSINGBALANCE: "-2000.00" })))[0].pending_amount).toBe(2000);
    expect(parseBillsResponse(wrap(bill({ CLOSINGBALANCE: -750.5 })))[0].pending_amount).toBe(750.5);
  });

  it("drops bills with a zero closing balance", () => {
    const rows = parseBillsResponse(
      wrap([bill({ CLOSINGBALANCE: "0" }), bill({ NAME: "INV-2", CLOSINGBALANCE: "" }), bill({ NAME: "INV-3" })]),
    );
    expect(rows.map((r) => r.bill_name)).toEqual(["INV-3"]);
  });

  it("converts Tally dates to ISO and blanks bad ones", () => {
    const [row] = parseBillsResponse(wrap(bill({ BILLDATE: 20260415, BILLDUE: "" })));
    expect(row.bill_date).toBe("2026-04-15");
    expect(row.due_date).toBeNull();
  });

  it("reads the {_: ...} / #text object forms and trims names", () => {
    const [row] = parseBillsResponse(
      wrap(bill({ NAME: { _: " INV-9 " }, PARENT: { "#text": "ABC & Co" }, CLOSINGBALANCE: { "#text": "-10.00" } })),
    );
    expect(row.bill_name).toBe("INV-9");
    expect(row.party_ledger_name).toBe("ABC & Co");
    expect(row.pending_amount).toBe(10);
  });

  it("skips bills without a name or party, and returns [] for no collection", () => {
    expect(parseBillsResponse(wrap([bill({ NAME: "" }), bill({ PARENT: undefined })]))).toEqual([]);
    expect(parseBillsResponse({ ENVELOPE: { BODY: { DATA: {} } } })).toEqual([]);
    expect(parseBillsResponse(undefined)).toEqual([]);
  });

  it("keeps leading zeros in bill names when parsed with BILL_TEXT_TAGS", () => {
    const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
      <BILL NAME="0012"><NAME>0012</NAME><PARENT>ABC &amp; Co</PARENT>
      <BILLDATE TYPE="Date">20260415</BILLDATE><BILLDUE TYPE="Date">20260515</BILLDUE>
      <OPENINGBALANCE TYPE="Amount">-500.00</OPENINGBALANCE><CLOSINGBALANCE TYPE="Amount">-500.00</CLOSINGBALANCE></BILL>
    </COLLECTION></DATA></BODY></ENVELOPE>`;
    const [row] = parseBillsResponse(parseXMLKeepText(xml, BILL_TEXT_TAGS));
    expect(row.bill_name).toBe("0012");
    expect(row.party_ledger_name).toBe("ABC & Co");
    expect(row.pending_amount).toBe(500);
  });
});

describe("bulk outstanding bills filter", () => {
  it("includes ledgers in sub-groups of Sundry Debtors", async () => {
    const { getOutstandingBillsXML } = await import("../../src/services/xmlBuilder.js");
    const xml = getOutstandingBillsXML("Acme");
    expect(xml).toContain('$$IsLedOfGrp:$Parent:"Sundry Debtors"');
    expect(xml).not.toContain("$Parent:Ledger:$Parent");
  });
});

describe("isBillwiseOn", () => {
  it("reads Tally's ISBILLWISEON in every parsed form", async () => {
    const { isBillwiseOn } = await import("../../src/services/partyBills.service.js");
    expect(isBillwiseOn("Yes")).toBe(true);
    expect(isBillwiseOn(" yes ")).toBe(true);
    expect(isBillwiseOn({ _: "Yes" })).toBe(true);
    expect(isBillwiseOn({ "#text": "Yes" })).toBe(true);
    expect(isBillwiseOn("No")).toBe(false);
    expect(isBillwiseOn(undefined)).toBe(false);
    expect(isBillwiseOn("")).toBe(false);
  });
});

describe("all-ledgers sync request", () => {
  it("fetches ISBILLWISEON", async () => {
    const { getAllLedgersXML } = await import("../../src/services/xmlBuilder.js");
    expect(getAllLedgersXML("Acme")).toContain("ISBILLWISEON");
  });
});

describe("billsResponseError", () => {
  const ok = `<ENVELOPE><BODY><DATA><COLLECTION>
    <BILL><NAME>INV-1</NAME><PARENT>ABC</PARENT><CLOSINGBALANCE>-1.00</CLOSINGBALANCE></BILL>
  </COLLECTION></DATA></BODY></ENVELOPE>`;
  const check = async (xml) => {
    const { billsResponseError } = await import("../../src/services/partyBills.service.js");
    return billsResponseError(xml, xml ? parseXMLKeepText(xml, BILL_TEXT_TAGS) : undefined);
  };

  it("accepts a well-formed collection response, including one with no bills", async () => {
    expect(await check(ok)).toBeNull();
    expect(await check("<ENVELOPE><BODY><DATA><COLLECTION></COLLECTION></DATA></BODY></ENVELOPE>")).toBeNull();
  });

  it("flags an empty response, ERRORMSG and Unknown Request", async () => {
    expect(await check("")).toMatch(/error/i);
    expect(await check("<ENVELOPE><ERRORMSG>Bad</ERRORMSG></ENVELOPE>")).toMatch(/error/i);
    expect(await check("<ENVELOPE>Unknown Request</ENVELOPE>")).toMatch(/error/i);
  });

  it("flags <STATUS>0</STATUS>, as the /ledgers route does", async () => {
    expect(await check("<ENVELOPE><HEADER><STATUS>0</STATUS></HEADER><BODY><DATA></DATA></BODY></ENVELOPE>")).toMatch(/error/i);
    expect(await check("<ENVELOPE><HEADER><STATUS> 0 </STATUS></HEADER><BODY><DATA><COLLECTION/></DATA></BODY></ENVELOPE>")).toMatch(/error/i);
  });

  it("flags a response without ENVELOPE/BODY/DATA, so the stored bills are not wiped", async () => {
    expect(await check("<RESPONSE>Something else</RESPONSE>")).toMatch(/DATA/);
    expect(await check("<ENVELOPE><BODY></BODY></ENVELOPE>")).toMatch(/DATA/);
    expect(await check("<ENVELOPE><HEADER><STATUS>1</STATUS></HEADER></ENVELOPE>")).toMatch(/DATA/);
  });
});
