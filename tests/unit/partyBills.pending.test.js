import { describe, it, expect } from "vitest";
import { applyOwnPushes, agstRefLines } from "../../src/services/partyBills.service.js";

const bills = () => [
  { bill_name: "INV-101", bill_date: "2026-04-01", due_date: null, pending_amount: 2000 },
  { bill_name: "INV-102", bill_date: "2026-04-10", due_date: null, pending_amount: 800 },
];

describe("applyOwnPushes", () => {
  it("subtracts a pushed Agst Ref amount from its bill", () => {
    const out = applyOwnPushes(bills(), [{ name: "INV-101", amount: 500 }]);
    expect(out.find((b) => b.bill_name === "INV-101").pending_amount).toBe(1500);
    expect(out.find((b) => b.bill_name === "INV-102").pending_amount).toBe(800);
  });

  it("adds up several pushes against the same bill", () => {
    const out = applyOwnPushes(bills(), [
      { name: "INV-101", amount: 500 },
      { name: "INV-101", amount: 250.5 },
    ]);
    expect(out[0].pending_amount).toBe(1249.5);
  });

  it("ignores a push for a bill that is not in the list", () => {
    const out = applyOwnPushes(bills(), [{ name: "INV-999", amount: 500 }]);
    expect(out).toEqual(bills());
  });

  it("floors an over-push at 0 and keeps the bill", () => {
    const out = applyOwnPushes(bills(), [{ name: "INV-102", amount: 1000 }]);
    expect(out).toHaveLength(2);
    expect(out.find((b) => b.bill_name === "INV-102").pending_amount).toBe(0);
  });

  it("does not mutate its input", () => {
    const input = bills();
    applyOwnPushes(input, [{ name: "INV-101", amount: 500 }]);
    expect(input[0].pending_amount).toBe(2000);
  });

  it("avoids float drift", () => {
    const out = applyOwnPushes(
      [{ bill_name: "A", pending_amount: 0.3 }],
      [{ name: "A", amount: 0.1 }, { name: "A", amount: 0.2 }],
    );
    expect(out[0].pending_amount).toBe(0);
  });
});

describe("agstRefLines", () => {
  it("keeps only Agst Ref lines from bill_allocations arrays", () => {
    const rows = [
      [
        { type: "Agst Ref", name: "INV-101", amount: 500 },
        { type: "New Ref", name: "INV-101", amount: 100 },
        { type: "On Account", amount: 50 },
      ],
      [{ type: "Advance", name: "ADV-1", amount: 10 }, { type: "Agst Ref", name: "INV-102", amount: "200" }],
      null,
    ];
    expect(agstRefLines(rows)).toEqual([
      { name: "INV-101", amount: 500 },
      { name: "INV-102", amount: 200 },
    ]);
  });

  it("New Ref / On Account lines never reduce a bill", () => {
    const pushed = agstRefLines([[{ type: "New Ref", name: "INV-101", amount: 500 }, { type: "On Account", amount: 9 }]]);
    expect(applyOwnPushes(bills(), pushed)).toEqual(bills());
  });
});
