import { describe, it, expect, vi } from "vitest";

// The service imports the DB pool and the connector at load time; the pure
// functions under test use neither.
vi.mock("../../src/db/index.js", () => ({ default: { query: vi.fn() } }));
vi.mock("../../src/services/connectorSync.service.js", () => ({
  sendToTallyViaConnector: vi.fn(),
  CONNECTOR_NOT_PICKING_UP_CODE: "CONNECTOR_NOT_PICKING_UP",
}));
vi.mock("../../src/services/connectorOwner.service.js", () => ({
  resolveConnectorForCompany: vi.fn(),
}));

const { parseLicenceReply, decideLicensed } = await import("../../src/services/tallyLicence.service.js");

const reply = (result) =>
  `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><RESULT TYPE="Logical">${result}</RESULT></DATA></BODY></ENVELOPE>`;

describe("parseLicenceReply", () => {
  it("reads Yes / No", () => {
    expect(parseLicenceReply(reply("Yes"))).toBe(true);
    expect(parseLicenceReply(reply("No"))).toBe(false);
  });

  it("is null without a STATUS 1 reply", () => {
    expect(parseLicenceReply("")).toBeNull();
    expect(parseLicenceReply("<ENVELOPE><STATUS>0</STATUS></ENVELOPE>")).toBeNull();
  });
});

describe("decideLicensed", () => {
  it("licensed mode Yes is licensed, whatever else", () => {
    expect(decideLicensed(true, null)).toBe(true);
    expect(decideLicensed(true, true)).toBe(true);
  });

  it("a multi-user licence used over the network (licensed mode No, educational No) is licensed", () => {
    expect(decideLicensed(false, false)).toBe(true);
  });

  it("Educational mode refuses", () => {
    expect(decideLicensed(false, true)).toBe(false);
    expect(decideLicensed(null, true)).toBe(false);
  });

  it("falls back to the licensed-mode answer when educational mode is unknown", () => {
    expect(decideLicensed(false, null)).toBe(false);
    expect(decideLicensed(null, null)).toBeNull();
  });

  it("an unknown licensed mode with educational No is licensed", () => {
    expect(decideLicensed(null, false)).toBe(true);
  });
});
