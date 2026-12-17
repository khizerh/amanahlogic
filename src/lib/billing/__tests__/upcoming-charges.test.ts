import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/stripe", () => ({ stripe: null }));
vi.mock("@/lib/email/send-upcoming-charge", () => ({ sendUpcomingChargeEmail: vi.fn() }));

import { noticeWindow, checkStripeCharge } from "../upcoming-charges";

const ts = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;

describe("noticeWindow", () => {
  it("covers charges 2 to 7 days out", () => {
    expect(noticeWindow("2026-12-25")).toEqual({ from: "2026-12-27", to: "2027-01-01" });
  });
});

describe("checkStripeCharge", () => {
  const base = { ledgerDue: "2027-01-01", status: "trialing", paused: false, nextChargeAt: ts("2027-01-01"), amountCents: 25984 };

  it("passes when Stripe charges on the ledger's date", () => {
    expect(checkStripeCharge(base)).toEqual({ ok: true, amountCents: 25984 });
  });

  it("tolerates a couple of days of drift", () => {
    expect(checkStripeCharge({ ...base, nextChargeAt: ts("2027-01-03") }).ok).toBe(true);
  });

  it("refuses when Stripe will charge on a different date", () => {
    expect(checkStripeCharge({ ...base, nextChargeAt: ts("2027-04-17") })).toMatchObject({
      ok: false,
      reason: "date_mismatch",
    });
  });

  it("refuses a paused, dead or zero-amount subscription", () => {
    expect(checkStripeCharge({ ...base, paused: true })).toMatchObject({ reason: "paused" });
    expect(checkStripeCharge({ ...base, status: "past_due" })).toMatchObject({ reason: "not_collecting" });
    expect(checkStripeCharge({ ...base, amountCents: 0 })).toMatchObject({ reason: "no_amount" });
    expect(checkStripeCharge({ ...base, nextChargeAt: null })).toMatchObject({ reason: "date_mismatch" });
  });
});
