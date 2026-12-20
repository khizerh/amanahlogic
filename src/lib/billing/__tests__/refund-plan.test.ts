import { describe, it, expect } from "vitest";
import { planRefund, monthsEarlier, type RefundPlanInput } from "../refund-plan";

const base = (o: Partial<RefundPlanInput> = {}): RefundPlanInput => ({
  totalCharged: 100,
  alreadyRefundedCents: 0,
  monthsCredited: 3,
  membership: { paidMonths: 10, nextPaymentDue: "2027-06-15" },
  ...o,
});
const ok = (o: Partial<RefundPlanInput> = {}) => {
  const p = planRefund(base(o));
  if (!p.ok) throw new Error(`expected ok, got ${p.error}`);
  return p;
};

describe("planRefund amount", () => {
  it("defaults to everything left", () => {
    expect(ok().refundCents).toBe(10000);
    expect(ok({ alreadyRefundedCents: 2500 }).refundCents).toBe(7500);
    expect(ok({ amount: null }).refundCents).toBe(10000);
  });
  it("rejects more than left, zero, negative, NaN, Infinity, non-number", () => {
    for (const amount of [100.01, 0, -5, NaN, Infinity, "50" as unknown as number, true as unknown as number]) {
      expect(planRefund(base({ amount })).ok, String(amount)).toBe(false);
    }
    expect(planRefund(base({ alreadyRefundedCents: 2500, amount: 75.01 })).ok).toBe(false);
  });
  it("rejects when nothing is left or nothing was charged", () => {
    expect(planRefund(base({ alreadyRefundedCents: 10000 })).ok).toBe(false);
    expect(planRefund(base({ alreadyRefundedCents: 12000 })).ok).toBe(false);
    expect(planRefund(base({ totalCharged: 0 })).ok).toBe(false);
  });
  it("sub-cent amount that rounds to zero is rejected", () => {
    expect(planRefund(base({ amount: 0.004 })).ok).toBe(false);
  });
});

describe("planRefund isFull and floating point", () => {
  it("is full exactly when total refunded reaches the charge", () => {
    expect(ok({ amount: 99.99 }).isFull).toBe(false);
    expect(ok({ amount: 100 }).isFull).toBe(true);
    expect(ok({ alreadyRefundedCents: 9999, amount: 0.01 }).isFull).toBe(true);
  });
  it("507.01 refunded as 463.44 then 43.57 comes out full with no drift", () => {
    const first = ok({ totalCharged: 507.01, amount: 463.44 });
    expect(first.isFull).toBe(false);
    expect(first.totalRefundedCents).toBe(46344);
    const second = ok({ totalCharged: 507.01, alreadyRefundedCents: first.totalRefundedCents, amount: 43.57 });
    expect(second.refundCents).toBe(4357);
    expect(second.totalRefundedCents).toBe(50701);
    expect(second.isFull).toBe(true);
  });
  it("0.1 + 0.2 style amounts round to cents", () => {
    expect(ok({ amount: 0.1 + 0.2 }).refundCents).toBe(30);
    expect(ok({ totalCharged: 0.3, amount: 0.1 + 0.2 }).isFull).toBe(true);
    expect(ok({ amount: 1.005 * 3 }).refundCents).toBe(Math.round(1.005 * 3 * 100));
    expect(ok({ totalCharged: 19.99, amount: 19.99 }).refundCents).toBe(1999);
  });
});

describe("planRefund months", () => {
  it("full refund takes back all credited; partial takes none", () => {
    expect(ok().takeBackMonths).toBe(3);
    expect(ok({ amount: 50 }).takeBackMonths).toBe(0);
  });
  it("a partial that completes the total takes back all", () => {
    expect(ok({ alreadyRefundedCents: 5000, amount: 50 }).takeBackMonths).toBe(3);
  });
  it("honours explicit values 0..credited", () => {
    expect(ok({ takeBackMonths: 0 }).takeBackMonths).toBe(0);
    expect(ok({ takeBackMonths: 2 }).takeBackMonths).toBe(2);
    expect(ok({ amount: 10, takeBackMonths: 3 }).takeBackMonths).toBe(3);
  });
  it("rejects negative, fractional, too many, NaN", () => {
    for (const t of [-1, 1.5, 4, NaN, Infinity]) {
      expect(planRefund(base({ takeBackMonths: t })).ok, String(t)).toBe(false);
    }
  });
  it("monthsCredited 0 → zero months, and explicit 1 is rejected", () => {
    expect(ok({ monthsCredited: 0 }).takeBackMonths).toBe(0);
    expect(planRefund(base({ monthsCredited: 0, takeBackMonths: 1 })).ok).toBe(false);
  });
  it("newPaidMonths never below 0", () => {
    const p = ok({ membership: { paidMonths: 1, nextPaymentDue: null } });
    expect(p.takeBackMonths).toBe(3);
    expect(p.newPaidMonths).toBe(0);
    expect(ok().newPaidMonths).toBe(7);
  });
  it("newNextPaymentDue moves back; unchanged with 0 months or no date", () => {
    expect(ok().newNextPaymentDue).toBe("2027-03-15");
    expect(ok({ amount: 10 }).newNextPaymentDue).toBe("2027-06-15");
    expect(ok({ membership: { paidMonths: 5, nextPaymentDue: null } }).newNextPaymentDue).toBeNull();
    expect(ok({ membership: { paidMonths: 5, nextPaymentDue: "2027-06-15T00:00:00Z" } }).newNextPaymentDue).toBe("2027-03-15");
  });
});

describe("monthsEarlier", () => {
  it("handles the cases", () => {
    expect(monthsEarlier("2027-01-01", 1)).toBe("2026-12-01");
    expect(monthsEarlier("2027-03-31", 1)).toBe("2027-02-28");
    expect(monthsEarlier("2028-03-31", 1)).toBe("2028-02-29");
    expect(monthsEarlier("2027-06-15", 12)).toBe("2026-06-15");
    expect(monthsEarlier("2027-02-10", 13)).toBe("2026-01-10");
    expect(monthsEarlier("2027-01-10", 13)).toBe("2025-12-10");
    expect(monthsEarlier("2027-01-10", 25)).toBe("2024-12-10");
    expect(monthsEarlier("2024-02-29", 12)).toBe("2023-02-28");
    expect(monthsEarlier("2027-05-31", 1)).toBe("2027-04-30");
  });
  it("0 or negative months returns the date unchanged", () => {
    expect(monthsEarlier("2027-03-31", 0)).toBe("2027-03-31");
    expect(monthsEarlier("2027-03-31", -2)).toBe("2027-03-31");
  });
});
