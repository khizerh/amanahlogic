/**
 * planSponsoredApproval: what approving a sponsor's request does to the sponsor's money.
 *
 * Money code, so the maths is real: calculateFees (via @/lib/stripe), quoteArrears,
 * quoteSponsoredStart and planPaidThrough are all the real functions. Only the
 * things that would need a database or a Next runtime are stubbed ("server-only"
 * and the DB services that setup-link.ts imports).
 *
 * Pinned here:
 *  - two routes: card_on_file, or payment_link with a reason (enrollment fee first,
 *    then past dues, then no card)
 *  - what the sponsor pays up front (dueNowCents) is always fee + past dues + first
 *    dues unless the first dues are deferred to a future date
 *  - a plan that cannot be billed returns { ok: false } instead of a half-built plan
 *  - messages for the admin are in the third person
 *
 * Dates: today "2026-12-20", now = 2026-12-20 20:00 UTC (noon in Los Angeles).
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(), createServiceRoleClient: vi.fn(), createClientForContext: vi.fn() }));
vi.mock("@/lib/database/memberships", () => ({ MembershipsService: {} }));
vi.mock("@/lib/database/members", () => ({ MembersService: {} }));
vi.mock("@/lib/database/plans", () => ({ PlansService: {} }));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: {} }));

import { calculateFees } from "@/lib/stripe";
import { planSponsoredApproval, type SponsoredApprovalPlanInput, type SponsoredApprovalPlanOk } from "../approval-plan";
import type { BillingFrequency } from "@/lib/types";

const TODAY = "2026-12-20";
const NOW_S = Date.UTC(2026, 11, 20, 20) / 1000;

type Overrides = Partial<Omit<SponsoredApprovalPlanInput, "sponsor" | "org" | "plan">> & {
  sponsor?: Partial<SponsoredApprovalPlanInput["sponsor"]>;
  org?: Partial<SponsoredApprovalPlanInput["org"]>;
  plan?: Partial<SponsoredApprovalPlanInput["plan"]>;
};

function input(o: Overrides = {}): SponsoredApprovalPlanInput {
  return {
    plan: { pricing: { monthly: 50, biannual: 290, annual: 550 }, enrollmentFee: 100, ...o.plan },
    org: {
      platformFees: { monthly: 2, biannual: 9, annual: 12 },
      platformFeeDiscounts: {},
      passFeesToMember: false,
      timezone: "America/Los_Angeles",
      ...o.org,
    },
    billingFrequency: o.billingFrequency ?? "annual",
    relationship: o.relationship ?? "other",
    paidThrough: o.paidThrough === undefined ? null : o.paidThrough,
    enrollmentFeeStatus: o.enrollmentFeeStatus ?? "waived",
    sponsor: {
      memberId: "sponsor_1",
      hasCard: true,
      hasEmail: true,
      membership: { status: "current", payerMemberId: null },
      ...o.sponsor,
    },
    today: o.today ?? TODAY,
    nowSeconds: o.nowSeconds ?? NOW_S,
  };
}

function plan(o: Overrides = {}) {
  return planSponsoredApproval(input(o));
}

function okPlan(o: Overrides = {}): SponsoredApprovalPlanOk {
  const result = plan(o);
  if (!result.ok) throw new Error(`expected an ok plan, got: ${result.error}`);
  return result;
}

function errorOf(o: Overrides = {}): string {
  const result = plan(o);
  if (result.ok) throw new Error(`expected an error, got a ${result.route} plan`);
  return result.error;
}

// ===========================================================================
// The simple cases
// ===========================================================================
describe("never paid, sponsor has a card, nothing else owed", () => {
  it("starts on the card, charged right away", () => {
    const p = okPlan({ billingFrequency: "annual" });

    expect(p).toMatchObject({
      ok: true,
      route: "card_on_file",
      linkReason: null,
      nextPaymentDue: null,
      billingDay: null,
      firstChargeOn: null,
      billingFrequency: "annual",
      enrollmentFeeChargeCents: 0,
    });
    expect(p.arrears.arrearsMonths).toBe(0);
    expect(p.arrears.chargeAmountCents).toBe(0);
  });

  it("charges one period of dues plus the platform fee, and that is all that is due now", () => {
    expect(okPlan({ billingFrequency: "monthly" })).toMatchObject({ duesChargeCents: 5000 + 200, dueNowCents: 5200 });
    expect(okPlan({ billingFrequency: "biannual" })).toMatchObject({ duesChargeCents: 29000 + 900, dueNowCents: 29900 });
    expect(okPlan({ billingFrequency: "annual" })).toMatchObject({ duesChargeCents: 55000 + 1200, dueNowCents: 56200 });
  });

  it("grosses the dues up for Stripe's fee when the organization passes fees on", () => {
    const p = okPlan({ billingFrequency: "annual", org: { passFeesToMember: true } });

    expect(p.duesChargeCents).toBe(calculateFees(55000, 12, true).chargeAmountCents);
    expect(p.duesChargeCents).toBeGreaterThan(56200);
    expect(p.dueNowCents).toBe(p.duesChargeCents);
  });
});

describe("paid through a future date", () => {
  it("bills from the next day, defers the first charge, and does not ask for dues now", () => {
    const p = okPlan({ paidThrough: "2026-12-31" });

    expect(p).toMatchObject({
      route: "card_on_file",
      nextPaymentDue: "2027-01-01",
      billingDay: 1,
      firstChargeOn: "2027-01-01",
      dueNowCents: 0,
    });
    expect(p.duesChargeCents).toBe(56200);
  });

  it("defers the same way on the payment-link route, and the link total leaves the dues out", () => {
    const p = okPlan({ paidThrough: "2026-12-31", sponsor: { hasCard: false } });

    expect(p).toMatchObject({ route: "payment_link", linkReason: "no_card", firstChargeOn: "2027-01-01", dueNowCents: 0 });
  });

  it("takes the billing day from the next day, not from paid-through", () => {
    expect(okPlan({ paidThrough: "2027-03-14" })).toMatchObject({ nextPaymentDue: "2027-03-15", billingDay: 15 });
    expect(okPlan({ paidThrough: "2027-05-27" })).toMatchObject({ nextPaymentDue: "2027-05-28", billingDay: 28 });
  });

  it("crosses a year end and a leap day correctly", () => {
    expect(okPlan({ paidThrough: "2028-02-29" })).toMatchObject({ nextPaymentDue: "2028-03-01", billingDay: 1 });
    expect(okPlan({ paidThrough: "2027-12-31" })).toMatchObject({ nextPaymentDue: "2028-01-01", billingDay: 1 });
  });

  it("still asks for the enrollment fee up front, with the dues deferred", () => {
    const p = okPlan({ paidThrough: "2026-12-31", enrollmentFeeStatus: "unpaid" });

    expect(p.route).toBe("payment_link");
    expect(p.firstChargeOn).toBe("2027-01-01");
    expect(p.dueNowCents).toBe(p.enrollmentFeeChargeCents);
    expect(p.dueNowCents).toBe(10000);
  });
});

describe("card route: a due date inside 48 hours is charged right away", () => {
  it.each([
    ["paid through today", "2026-12-20"],
    ["paid through yesterday", "2026-12-19"],
    ["paid through two days ago", "2026-12-18"],
    ["paid through tomorrow (next due is 28 hours away)", "2026-12-21"],
  ])("%s", (_label, paidThrough) => {
    const p = okPlan({ paidThrough });

    expect(p.route).toBe("card_on_file");
    expect(p.firstChargeOn).toBeNull();
    expect(p.dueNowCents).toBe(p.duesChargeCents);
  });

  it("defers once the due date is more than 48 hours away", () => {
    // paid through 12-22 -> next due 12-23 00:00 UTC, which is 52 hours after now.
    const p = okPlan({ paidThrough: "2026-12-22" });

    expect(p.firstChargeOn).toBe("2026-12-23");
    expect(p.dueNowCents).toBe(0);
  });

  it("keeps the next-payment date even when it charges right away", () => {
    expect(okPlan({ paidThrough: "2026-12-20" })).toMatchObject({ nextPaymentDue: "2026-12-21", billingDay: 21 });
  });
});

describe("payment-link route: a due date still ahead is deferred", () => {
  it("defers when paid through today (next due tomorrow), the same rule every other link uses", () => {
    const p = okPlan({ paidThrough: "2026-12-20", sponsor: { hasCard: false } });

    expect(p.route).toBe("payment_link");
    expect(p.firstChargeOn).toBe("2026-12-21");
    expect(p.dueNowCents).toBe(0);
  });

  it("charges the dues with the link once the due date is today or earlier", () => {
    const p = okPlan({ paidThrough: "2026-12-19", sponsor: { hasCard: false } });

    expect(p.firstChargeOn).toBeNull();
    expect(p.dueNowCents).toBe(p.duesChargeCents);
  });
});

// ===========================================================================
// Past dues
// ===========================================================================
describe("paid through a date well in the past", () => {
  const stale = "2025-12-31"; // next due 2026-01-01, today 2026-12-20: Jan..Nov owed

  it("owes past dues, so the sponsor gets a link even though they have a card", () => {
    const p = okPlan({ paidThrough: stale });

    expect(p.route).toBe("payment_link");
    expect(p.linkReason).toBe("past_dues");
    expect(p.arrears.arrearsMonths).toBe(11);
    expect(p.arrears.owedMonths).toBe(11);
    expect(p.arrears.periodLabel).toBe("Jan – Nov 2026");
  });

  it("prices the past dues at the monthly rate with the monthly platform fee on every month", () => {
    const p = okPlan({ paidThrough: stale });

    expect(p.arrears.chargeAmountCents).toBe(calculateFees(11 * 5000, 11 * 2, false).chargeAmountCents);
    expect(p.arrears.chargeAmountCents).toBe(57200);
  });

  it("puts the past dues and the first dues in what is due now", () => {
    const p = okPlan({ paidThrough: stale, billingFrequency: "annual" });

    expect(p.firstChargeOn).toBeNull();
    expect(p.dueNowCents).toBe(p.arrears.chargeAmountCents + p.duesChargeCents);
    expect(p.dueNowCents).toBe(57200 + 56200);
  });

  it("adds an unpaid enrollment fee on top", () => {
    const p = okPlan({ paidThrough: stale, enrollmentFeeStatus: "unpaid" });

    expect(p.dueNowCents).toBe(10000 + 57200 + 56200);
  });

  it("owes one month when paid through the end of October", () => {
    // paid through 2026-10-31, next due 2026-11-01, today Dec 20: Nov owed (Dec is the current period)
    const p = okPlan({ paidThrough: "2026-10-31" });

    expect(p.arrears.arrearsMonths).toBe(1);
    expect(p.linkReason).toBe("past_dues");
  });

  it("owes nothing when the next due date is in the current month", () => {
    const p = okPlan({ paidThrough: "2026-11-30" }); // next due 2026-12-01

    expect(p.arrears.arrearsMonths).toBe(0);
    expect(p.route).toBe("card_on_file");
    expect(p.firstChargeOn).toBeNull();
    expect(p.dueNowCents).toBe(p.duesChargeCents);
  });
});

// ===========================================================================
// Enrollment fee
// ===========================================================================
describe("enrollment fee", () => {
  it("unpaid: the fee is in what is due now and the route is a link, even with a card", () => {
    const p = okPlan({ enrollmentFeeStatus: "unpaid" });

    expect(p.route).toBe("payment_link");
    expect(p.linkReason).toBe("enrollment_fee");
    expect(p.enrollmentFeeChargeCents).toBe(10000);
    expect(p.dueNowCents).toBe(10000 + p.duesChargeCents);
  });

  it.each(["waived", "paid"] as const)("%s: no fee, and the card route stays open", (enrollmentFeeStatus) => {
    const p = okPlan({ enrollmentFeeStatus });

    expect(p.enrollmentFeeChargeCents).toBe(0);
    expect(p.route).toBe("card_on_file");
  });

  it("carries no platform fee, and Stripe's cut only when the organization passes fees on", () => {
    expect(okPlan({ enrollmentFeeStatus: "unpaid", org: { passFeesToMember: false } }).enrollmentFeeChargeCents).toBe(10000);
    expect(okPlan({ enrollmentFeeStatus: "unpaid", org: { passFeesToMember: true } }).enrollmentFeeChargeCents).toBe(
      calculateFees(10000, 0, true).chargeAmountCents
    );
  });

  it("is not grossed up when the organization opted enrollment out of passing fees", () => {
    const p = okPlan({ enrollmentFeeStatus: "unpaid", org: { passFeesToMember: true, passFeesOnEnrollment: false } });

    expect(p.enrollmentFeeChargeCents).toBe(10000);
  });

  it("is grossed up when passing fees is on and enrollment is not opted out", () => {
    const p = okPlan({ enrollmentFeeStatus: "unpaid", org: { passFeesToMember: true, passFeesOnEnrollment: true } });

    expect(p.enrollmentFeeChargeCents).toBe(10330);
  });

  it("a plan with no enrollment fee never forces a link, even when the status says unpaid", () => {
    const p = okPlan({ enrollmentFeeStatus: "unpaid", plan: { enrollmentFee: 0 } });

    expect(p.enrollmentFeeChargeCents).toBe(0);
    expect(p.route).toBe("card_on_file");
    expect(p.linkReason).toBeNull();
  });

  it("rounds a fee with cents to the cent without floating-point drift", () => {
    expect(okPlan({ enrollmentFeeStatus: "unpaid", plan: { enrollmentFee: 100.1 } }).enrollmentFeeChargeCents).toBe(10010);
    expect(okPlan({ enrollmentFeeStatus: "unpaid", plan: { enrollmentFee: 99.99 } }).enrollmentFeeChargeCents).toBe(9999);
  });
});

// ===========================================================================
// Which reason wins
// ===========================================================================
describe("the reason a link is sent", () => {
  const owing = "2025-12-31";

  it("enrollment fee beats past dues and no card", () => {
    expect(okPlan({ enrollmentFeeStatus: "unpaid", paidThrough: owing, sponsor: { hasCard: false } }).linkReason).toBe("enrollment_fee");
  });

  it("past dues beats no card", () => {
    expect(okPlan({ paidThrough: owing, sponsor: { hasCard: false } }).linkReason).toBe("past_dues");
  });

  it("no card is the reason when nothing else is owed", () => {
    expect(okPlan({ sponsor: { hasCard: false } }).linkReason).toBe("no_card");
  });

  it("a link with no card and nothing owed still asks for the first dues", () => {
    const p = okPlan({ sponsor: { hasCard: false }, billingFrequency: "monthly" });

    expect(p.dueNowCents).toBe(5200);
  });
});

// ===========================================================================
// Refusals
// ===========================================================================
describe("a payment link needs an address to go to", () => {
  it("fails when the sponsor has no email and a link would be sent", () => {
    expect(plan({ sponsor: { hasCard: false, hasEmail: false } })).toMatchObject({ ok: false });
    expect(plan({ enrollmentFeeStatus: "unpaid", sponsor: { hasEmail: false } })).toMatchObject({ ok: false });
    expect(plan({ paidThrough: "2025-12-31", sponsor: { hasEmail: false } })).toMatchObject({ ok: false });
  });

  it("says why, and what to do about it", () => {
    expect(errorOf({ sponsor: { hasCard: false, hasEmail: false } })).toMatch(/no email/i);
  });

  it("does not need an email on the card route", () => {
    const p = okPlan({ sponsor: { hasCard: true, hasEmail: false } });

    expect(p.route).toBe("card_on_file");
  });
});

describe("a sponsor who cannot sponsor", () => {
  it.each([
    ["has no membership", null],
    ["is cancelled", { status: "cancelled", payerMemberId: null }],
    ["is paid by someone else", { status: "current", payerMemberId: "payer_9" }],
  ])("returns not-ok when the sponsor's membership %s", (_label, membership) => {
    expect(plan({ sponsor: { membership } })).toMatchObject({ ok: false });
  });

  it.each([
    ["has no membership", null],
    ["is cancelled", { status: "cancelled", payerMemberId: null }],
    ["is paid by someone else", { status: "current", payerMemberId: "payer_9" }],
  ])("speaks about the sponsor in the third person when their membership %s", (_label, membership) => {
    const message = errorOf({ sponsor: { membership } });

    expect(message).toMatch(/^The sponsor/);
    expect(message).not.toMatch(/\byour\b/i);
  });

  it("gives a different message for each reason", () => {
    const messages = new Set([
      errorOf({ sponsor: { membership: null } }),
      errorOf({ sponsor: { membership: { status: "cancelled", payerMemberId: null } } }),
      errorOf({ sponsor: { membership: { status: "current", payerMemberId: "p" } } }),
    ]);
    expect(messages.size).toBe(3);
  });

  it("checks the sponsor before anything else, so a bad date does not hide it", () => {
    expect(errorOf({ paidThrough: "garbage", sponsor: { membership: null } })).toMatch(/no membership/i);
  });
});

describe("a paid-through date that cannot be used", () => {
  it.each([
    ["the next day is the 29th", "2026-12-28"],
    ["the next day is the 30th", "2027-04-29"],
    ["the next day is the 31st", "2027-01-30"],
    ["the next day is the 31st again", "2027-05-30"],
  ])("rejects a date where %s (%s)", (_label, paidThrough) => {
    expect(plan({ paidThrough })).toMatchObject({ ok: false });
  });

  it("accepts the 28th as the next day", () => {
    expect(okPlan({ paidThrough: "2027-01-27" })).toMatchObject({ nextPaymentDue: "2027-01-28", billingDay: 28 });
  });

  it.each([
    ["not a date", "soon"],
    ["a date with no zero padding", "2027-1-31"],
    ["a month that does not exist", "2027-13-01"],
    ["a day that does not exist", "2027-02-30"],
    ["a timestamp", "2027-01-31T00:00:00Z"],
  ])("rejects a malformed date: %s", (_label, paidThrough) => {
    expect(plan({ paidThrough })).toMatchObject({ ok: false });
  });

  it("rejects a date more than three years ahead and accepts one just inside", () => {
    expect(plan({ paidThrough: "2030-12-31" })).toMatchObject({ ok: false });
    expect(plan({ paidThrough: "2029-11-30" })).toMatchObject({ ok: true });
  });

  it("rejects a date more than three years back", () => {
    expect(plan({ paidThrough: "2022-12-31" })).toMatchObject({ ok: false });
  });

  it("passes the date error on to the admin", () => {
    expect(errorOf({ paidThrough: "2026-12-28" })).toMatch(/1st to the 28th/);
  });

  it("treats null and an empty string alike: never paid", () => {
    expect(okPlan({ paidThrough: null }).nextPaymentDue).toBeNull();
    expect(okPlan({ paidThrough: "" }).nextPaymentDue).toBeNull();
  });
});

describe("a plan with no price for the chosen frequency", () => {
  it.each([
    ["a price of 0", { monthly: 50, biannual: 0, annual: 550 }],
    ["no price at all", { monthly: 50, annual: 550 } as unknown as { monthly: number; biannual: number; annual: number }],
  ])("returns not-ok for %s", (_label, pricing) => {
    const result = plan({ billingFrequency: "biannual", plan: { pricing } });

    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(/no price/i);
  });

  it("still works for a frequency that is priced", () => {
    expect(plan({ billingFrequency: "annual", plan: { pricing: { monthly: 0, biannual: 0, annual: 550 } } })).toMatchObject({ ok: true });
  });

  it("returns not-ok when the whole plan is free", () => {
    expect(plan({ plan: { pricing: { monthly: 0, biannual: 0, annual: 0 } } })).toMatchObject({ ok: false });
  });
});

// ===========================================================================
// Relationship discount
// ===========================================================================
describe("the child discount on the platform fee", () => {
  const discounted = { platformFeeDiscounts: { child: 50 }, passFeesToMember: true };

  it("makes the dues charge for a child lower than for anyone else", () => {
    const child = okPlan({ relationship: "child", org: discounted });
    const other = okPlan({ relationship: "other", org: discounted });

    expect(child.duesChargeCents).toBeLessThan(other.duesChargeCents);
    expect(child.duesChargeCents).toBe(calculateFees(55000, 6, true).chargeAmountCents);
    expect(other.duesChargeCents).toBe(calculateFees(55000, 12, true).chargeAmountCents);
  });

  it("applies without passing fees on too", () => {
    const child = okPlan({ relationship: "child", org: { platformFeeDiscounts: { child: 50 } } });

    expect(child.duesChargeCents).toBe(55000 + 600);
  });

  it("does not touch the dues price itself, only the platform fee", () => {
    const child = okPlan({ relationship: "child", org: { platformFeeDiscounts: { child: 100 } } });

    expect(child.duesChargeCents).toBe(55000);
  });

  it("applies to past dues as well", () => {
    const child = okPlan({ relationship: "child", paidThrough: "2025-12-31", org: { platformFeeDiscounts: { child: 50 } } });
    const other = okPlan({ relationship: "other", paidThrough: "2025-12-31", org: { platformFeeDiscounts: { child: 50 } } });

    expect(child.arrears.chargeAmountCents).toBe(calculateFees(11 * 5000, 11 * 1, false).chargeAmountCents);
    expect(child.arrears.chargeAmountCents).toBeLessThan(other.arrears.chargeAmountCents);
  });

  it("gives no discount to a relationship the organization has not discounted", () => {
    const spouse = okPlan({ relationship: "spouse", org: { platformFeeDiscounts: { child: 50 } } });
    const other = okPlan({ relationship: "other", org: { platformFeeDiscounts: { child: 50 } } });

    expect(spouse.duesChargeCents).toBe(other.duesChargeCents);
  });

  it("gives no discount when the organization has no discounts configured", () => {
    const child = okPlan({ relationship: "child", org: { platformFeeDiscounts: {} } });
    const other = okPlan({ relationship: "other", org: { platformFeeDiscounts: {} } });

    expect(child.duesChargeCents).toBe(other.duesChargeCents);
  });

  it("does not change the enrollment fee, which never carries a platform fee", () => {
    const child = okPlan({ relationship: "child", enrollmentFeeStatus: "unpaid", org: discounted });
    const other = okPlan({ relationship: "other", enrollmentFeeStatus: "unpaid", org: discounted });

    expect(child.enrollmentFeeChargeCents).toBe(other.enrollmentFeeChargeCents);
  });
});

// ===========================================================================
// Invariants over many combinations
// ===========================================================================
describe("invariants across every combination", () => {
  const paidThroughs = [null, "2026-12-31", "2026-12-20", "2026-12-19", "2026-11-30", "2026-10-31", "2025-12-31", "2026-06-30"];
  const fees = ["unpaid", "paid", "waived"] as const;
  const frequencies: BillingFrequency[] = ["monthly", "biannual", "annual"];

  const combos: Overrides[] = [];
  for (const paidThrough of paidThroughs)
    for (const enrollmentFeeStatus of fees)
      for (const hasCard of [true, false])
        for (const billingFrequency of frequencies)
          for (const passFeesToMember of [true, false])
            for (const relationship of ["child", "other"] as const)
              combos.push({
                paidThrough,
                enrollmentFeeStatus,
                billingFrequency,
                relationship,
                sponsor: { hasCard },
                org: { passFeesToMember, platformFeeDiscounts: { child: 50 } },
              });

  it("covers a meaningful number of combinations", () => {
    expect(combos.length).toBe(8 * 3 * 2 * 3 * 2 * 2);
  });

  it("dueNowCents = enrollment fee + past dues + (first dues unless deferred), always", () => {
    for (const combo of combos) {
      const p = okPlan(combo);
      const expected = p.enrollmentFeeChargeCents + p.arrears.chargeAmountCents + (p.firstChargeOn ? 0 : p.duesChargeCents);
      expect(p.dueNowCents, JSON.stringify(combo)).toBe(expected);
    }
  });

  it("the card route is used exactly when there is a card, no fee owed and no past dues", () => {
    for (const combo of combos) {
      const p = okPlan(combo);
      const cardWorks = combo.sponsor!.hasCard === true && combo.enrollmentFeeStatus !== "unpaid" && p.arrears.arrearsMonths === 0;
      expect(p.route === "card_on_file", JSON.stringify(combo)).toBe(cardWorks);
      expect(p.linkReason === null, JSON.stringify(combo)).toBe(cardWorks);
    }
  });

  it("never asks for a negative amount, and the first dues are always positive", () => {
    for (const combo of combos) {
      const p = okPlan(combo);
      expect(p.dueNowCents).toBeGreaterThanOrEqual(0);
      expect(p.duesChargeCents).toBeGreaterThan(0);
      expect(p.enrollmentFeeChargeCents).toBeGreaterThanOrEqual(0);
      expect(p.arrears.chargeAmountCents).toBeGreaterThanOrEqual(0);
    }
  });

  it("a deferred first charge is always on a date after today, and goes with a next-payment date", () => {
    for (const combo of combos) {
      const p = okPlan(combo);
      if (p.firstChargeOn) {
        expect(p.firstChargeOn > TODAY).toBe(true);
        expect(p.firstChargeOn).toBe(p.nextPaymentDue);
      }
      expect(p.billingFrequency).toBe(combo.billingFrequency);
    }
  });

  it("past dues are owed only when the next-payment date is before this month", () => {
    for (const combo of combos) {
      const p = okPlan(combo);
      if (p.arrears.arrearsMonths > 0) {
        expect(p.nextPaymentDue).not.toBeNull();
        expect(p.nextPaymentDue! < "2026-12-01").toBe(true);
      }
    }
  });

  it("with no paid-through date nothing is deferred and nothing is owed", () => {
    for (const combo of combos.filter((c) => c.paidThrough === null)) {
      const p = okPlan(combo);
      expect(p.nextPaymentDue).toBeNull();
      expect(p.billingDay).toBeNull();
      expect(p.firstChargeOn).toBeNull();
      expect(p.arrears.arrearsMonths).toBe(0);
    }
  });
});
