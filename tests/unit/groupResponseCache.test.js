import { describe, it, expect } from "vitest";
import { rememberGroupResponse, takeGroupResponse } from "../../src/services/groupResponseCache.js";

describe("group response cache", () => {
  it("hands the stored response back once, for the same company", () => {
    rememberGroupResponse(23, "<ENVELOPE>groups</ENVELOPE>", 1000);
    expect(takeGroupResponse(22, 2000)).toBeNull();
    expect(takeGroupResponse("23", 2000)).toBe("<ENVELOPE>groups</ENVELOPE>");
    expect(takeGroupResponse(23, 2000)).toBeNull();
  });

  it("ignores a response older than 10 minutes", () => {
    rememberGroupResponse(5, "<x/>", 0);
    expect(takeGroupResponse(5, 10 * 60 * 1000 + 1)).toBeNull();
  });

  it("does not store empty responses", () => {
    rememberGroupResponse(6, "", 0);
    expect(takeGroupResponse(6, 1)).toBeNull();
  });
});
