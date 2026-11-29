import { describe, it, expect } from "vitest";
import { BILL_TYPES, validateBillAllocations } from "../../src/services/billAllocations.js";

describe("BILL_TYPES", () => {
  it("lists exactly the four Tally bill types", () => {
    expect(BILL_TYPES).toEqual(["Agst Ref", "New Ref", "Advance", "On Account"]);
  });
});

describe("validateBillAllocations", () => {
  it("treats null and [] as ok with no allocations", () => {
    expect(validateBillAllocations(null, 10000)).toEqual({ ok: true, allocations: [] });
    expect(validateBillAllocations([], 10000)).toEqual({ ok: true, allocations: [] });
  });

  it("accepts lines that sum to the receipt amount", () => {
    const res = validateBillAllocations(
      [
        { type: "Agst Ref", name: "INV-101", amount: 2000 },
        { type: "Agst Ref", name: "INV-105", amount: 8000 },
      ],
      10000,
    );
    expect(res).toEqual({
      ok: true,
      allocations: [
        { type: "Agst Ref", name: "INV-101", amount: 2000 },
        { type: "Agst Ref", name: "INV-105", amount: 8000 },
      ],
    });
  });

  it("rejects a total that differs from the receipt amount", () => {
    const res = validateBillAllocations(
      [
        { type: "Agst Ref", name: "INV-101", amount: 2000 },
        { type: "Agst Ref", name: "INV-105", amount: 7000 },
      ],
      10000,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("must equal");
  });

  it("rejects an unknown bill type", () => {
    const res = validateBillAllocations([{ type: "Agst", name: "INV-1", amount: 10000 }], 10000);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/type/i);
  });

  it("rejects Agst Ref with a blank name", () => {
    const res = validateBillAllocations([{ type: "Agst Ref", name: "   ", amount: 10000 }], 10000);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/name/i);
  });

  it("accepts On Account and strips its name", () => {
    const res = validateBillAllocations([{ type: "On Account", name: "x", amount: 10000 }], 10000);
    expect(res).toEqual({ ok: true, allocations: [{ type: "On Account", amount: 10000 }] });
  });

  it("compares sums in paise so float drift does not fail", () => {
    const res = validateBillAllocations(
      [
        { type: "Agst Ref", name: "INV-1", amount: 2000.5 },
        { type: "New Ref", name: " INV-2 ", amount: 7999.5 },
      ],
      10000,
    );
    expect(res.ok).toBe(true);
    expect(res.allocations[1]).toEqual({ type: "New Ref", name: "INV-2", amount: 7999.5 });
  });

  it("accepts 0.1 + 0.2 against 0.3 (paise compare, not float)", () => {
    const res = validateBillAllocations(
      [
        { type: "Advance", name: "ADV-1", amount: 0.1 },
        { type: "On Account", amount: 0.2 },
      ],
      0.3,
    );
    expect(res.ok).toBe(true);
  });

  it("rejects zero and negative amounts", () => {
    for (const amount of [0, -5]) {
      const res = validateBillAllocations([{ type: "On Account", amount }], amount);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/amount/i);
    }
  });

  it("rejects a non-numeric amount", () => {
    const res = validateBillAllocations([{ type: "On Account", amount: "abc" }], 10000);
    expect(res.ok).toBe(false);
  });

  it("rejects the same Agst Ref name used twice", () => {
    const res = validateBillAllocations(
      [
        { type: "Agst Ref", name: "INV-101", amount: 5000 },
        { type: "Agst Ref", name: "INV-101", amount: 5000 },
      ],
      10000,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("INV-101");
  });
});
