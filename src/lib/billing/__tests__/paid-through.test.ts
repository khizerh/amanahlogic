import { describe, it, expect } from "vitest";
import { planPaidThrough } from "../paid-through";
import { resolveSetupSchedule } from "../next-due-date";

describe("planPaidThrough", () => {
  const today = "2026-12-16";

  it("paid through Dec 31 means dues are owed Jan 1, billing on the 1st", () => {
    expect(planPaidThrough({ paidThrough: "2026-12-31", today, hasLiveSubscription: true })).toEqual({
      ok: true,
      nextPaymentDue: "2027-01-01",
      billingDay: 1,
    });
  });

  it("handles a leap day and month ends", () => {
    expect(planPaidThrough({ paidThrough: "2028-02-29", today, hasLiveSubscription: false })).toMatchObject({
      nextPaymentDue: "2028-03-01",
    });
    expect(planPaidThrough({ paidThrough: "2027-04-16", today, hasLiveSubscription: false })).toMatchObject({
      nextPaymentDue: "2027-04-17",
      billingDay: 17,
    });
  });

  it("rejects dates that are not real", () => {
    for (const paidThrough of ["2027-02-30", "2027-13-01", "12/31/2026", ""]) {
      expect(planPaidThrough({ paidThrough, today, hasLiveSubscription: false }).ok).toBe(false);
    }
  });

  it("rejects a next due day after the 28th", () => {
    for (const paidThrough of ["2027-01-28", "2027-01-29", "2027-01-30"]) {
      expect(planPaidThrough({ paidThrough, today, hasLiveSubscription: false }).ok).toBe(false);
    }
    expect(planPaidThrough({ paidThrough: "2027-01-27", today, hasLiveSubscription: false }).ok).toBe(true);
  });

  it("auto-pay needs the charge at least 3 days out", () => {
    expect(planPaidThrough({ paidThrough: "2026-12-17", today, hasLiveSubscription: true }).ok).toBe(false);
    expect(planPaidThrough({ paidThrough: "2026-12-18", today, hasLiveSubscription: true })).toMatchObject({
      ok: true,
      nextPaymentDue: "2026-12-19",
    });
  });

  it("a manual member can be set to a past date (shows as past due)", () => {
    expect(planPaidThrough({ paidThrough: "2026-08-14", today, hasLiveSubscription: false })).toMatchObject({
      ok: true,
      nextPaymentDue: "2026-08-15",
    });
  });

  it("rejects dates more than 3 years away", () => {
    expect(planPaidThrough({ paidThrough: "2031-12-31", today, hasLiveSubscription: false }).ok).toBe(false);
    expect(planPaidThrough({ paidThrough: "2020-12-31", today, hasLiveSubscription: false }).ok).toBe(false);
  });
});

describe("resolveSetupSchedule", () => {
  const today = "2026-12-16";

  it("a later ledger date beats the link's copy", () => {
    expect(
      resolveSetupSchedule({
        ledgerNextPaymentDue: "2027-01-01",
        linkSaysCurrent: true,
        linkNextPaymentDue: "2026-12-20",
        today,
      })
    ).toEqual({ memberIsCurrent: true, nextPaymentDue: "2027-01-01" });
  });

  it("a member marked paid ahead after the link went out is not charged today", () => {
    expect(
      resolveSetupSchedule({
        ledgerNextPaymentDue: "2027-01-01",
        linkSaysCurrent: false,
        linkNextPaymentDue: undefined,
        today,
      })
    ).toEqual({ memberIsCurrent: true, nextPaymentDue: "2027-01-01" });
  });

  it("with no future ledger date the link's copy is used unchanged", () => {
    expect(
      resolveSetupSchedule({ ledgerNextPaymentDue: null, linkSaysCurrent: false, linkNextPaymentDue: undefined, today })
    ).toEqual({ memberIsCurrent: false, nextPaymentDue: undefined });
    expect(
      resolveSetupSchedule({
        ledgerNextPaymentDue: "2026-12-10",
        linkSaysCurrent: true,
        linkNextPaymentDue: "2026-12-10",
        today,
      })
    ).toEqual({ memberIsCurrent: true, nextPaymentDue: "2026-12-10" });
    expect(
      resolveSetupSchedule({
        ledgerNextPaymentDue: "2026-12-16",
        linkSaysCurrent: false,
        linkNextPaymentDue: undefined,
        today,
      })
    ).toEqual({ memberIsCurrent: false, nextPaymentDue: undefined });
  });
});
