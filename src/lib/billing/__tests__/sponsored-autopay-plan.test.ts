/**
 * Sponsored auto-pay: who is ready to start on a sponsor's card, and what the
 * subscription would cost and when it would first charge.
 *
 * The money rule pinned here: the number shown to the sponsor (chargeAmountCents)
 * is exactly what calculateFees returns for the same inputs, and a deferred first
 * charge is only used when Stripe will accept it (more than 48 hours away).
 *
 * calculateFees and resolvePlatformFee are real on purpose. The only mock is
 * "server-only", which @/lib/stripe imports and which refuses to load outside Next.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { calculateFees } from "@/lib/stripe";
import {
  sponsorStartBlocker,
  isAwaitingSponsorCard,
  quoteSponsoredStart,
  type AwaitingSponsorFields,
} from "../sponsored-autopay-plan";
import type { BillingFrequency, Membership, Organization, Plan } from "@/lib/types";

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------
const PAYER = "payer_1";

/** 2026-12-20 20:00:00 UTC, in Unix seconds. */
const NOW = Date.UTC(2026, 11, 20, 20, 0, 0) / 1000;
const HOUR = 3600;
const dueTs = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 1000;
};

/** A membership that is ready to start on PAYER's card. */
function awaiting(overrides: Partial<AwaitingSponsorFields> = {}): AwaitingSponsorFields {
  return {
    payerMemberId: PAYER,
    status: "pending",
    stripeSubscriptionId: null,
    autoPayEnabled: false,
    subscriptionStatus: null,
    enrollmentFeeStatus: "paid",
    ...overrides,
  };
}

function plan(pricing = { monthly: 50, biannual: 290, annual: 550 }): Pick<Plan, "pricing"> {
  return { pricing };
}

type OrgFees = Pick<Organization, "platformFees" | "platformFeeDiscounts" | "passFeesToMember">;

function org(overrides: Partial<OrgFees> = {}): OrgFees {
  return {
    platformFees: { monthly: 2, biannual: 9, annual: 12 },
    platformFeeDiscounts: {},
    passFeesToMember: false,
    ...overrides,
  };
}

type QuoteMembership = Pick<Membership, "billingFrequency" | "nextPaymentDue">;

function quote(
  overrides: {
    membership?: Partial<QuoteMembership>;
    payerRelationship?: string | null;
    plan?: Pick<Plan, "pricing">;
    org?: OrgFees;
    nowSeconds?: number;
  } = {}
) {
  return quoteSponsoredStart({
    membership: { billingFrequency: "monthly", nextPaymentDue: null, ...overrides.membership },
    payerMemberId: PAYER,
    payerRelationship: overrides.payerRelationship,
    plan: overrides.plan ?? plan(),
    org: overrides.org ?? org(),
    nowSeconds: overrides.nowSeconds ?? NOW,
  });
}

// ---------------------------------------------------------------------------
// sponsorStartBlocker / isAwaitingSponsorCard
// ---------------------------------------------------------------------------
describe("sponsorStartBlocker", () => {
  it("returns null for a membership paid for by this member with nothing started yet", () => {
    expect(sponsorStartBlocker(awaiting(), PAYER)).toBeNull();
  });

  it.each(["paid", "waived"] as const)("does not block when the enrollment fee is %s", (enrollmentFeeStatus) => {
    expect(sponsorStartBlocker(awaiting({ enrollmentFeeStatus }), PAYER)).toBeNull();
  });

  it.each(["pending", "current", "lapsed"] as const)("does not block on a %s membership status", (status) => {
    expect(sponsorStartBlocker(awaiting({ status }), PAYER)).toBeNull();
  });

  it("blocks a membership whose payer is someone else", () => {
    expect(sponsorStartBlocker(awaiting({ payerMemberId: "payer_2" }), PAYER)).toMatch(/not paid for by this member/);
  });

  it("blocks a membership with no payer at all", () => {
    expect(sponsorStartBlocker(awaiting({ payerMemberId: null }), PAYER)).toMatch(/not paid for by this member/);
  });

  it("blocks a cancelled membership", () => {
    expect(sponsorStartBlocker(awaiting({ status: "cancelled" }), PAYER)).toMatch(/cancelled/);
  });

  it("blocks a membership that already has a Stripe subscription", () => {
    expect(sponsorStartBlocker(awaiting({ stripeSubscriptionId: "sub_1" }), PAYER)).toMatch(/already on/);
  });

  it("blocks a membership with auto-pay already enabled", () => {
    expect(sponsorStartBlocker(awaiting({ autoPayEnabled: true }), PAYER)).toMatch(/already on/);
  });

  it.each(["canceled", "past_due", "active", "trialing", "paused"] as const)(
    "blocks a membership whose subscription status is %s (a subscription existed; restart is a manual call)",
    (subscriptionStatus) => {
      expect(sponsorStartBlocker(awaiting({ subscriptionStatus }), PAYER)).toMatch(/restart it by hand/);
    }
  );

  it("blocks a membership whose enrollment fee is unpaid (the member's own link collects it)", () => {
    expect(sponsorStartBlocker(awaiting({ enrollmentFeeStatus: "unpaid" }), PAYER)).toMatch(/enrollment fee is unpaid/);
  });
});

describe("isAwaitingSponsorCard", () => {
  it("is true exactly when there is no blocker", () => {
    expect(isAwaitingSponsorCard(awaiting(), PAYER)).toBe(true);
  });

  it.each([
    ["another payer", awaiting({ payerMemberId: "payer_2" })],
    ["cancelled", awaiting({ status: "cancelled" })],
    ["subscription id set", awaiting({ stripeSubscriptionId: "sub_1" })],
    ["auto-pay on", awaiting({ autoPayEnabled: true })],
    ["ended subscription", awaiting({ subscriptionStatus: "canceled" })],
    ["unpaid enrollment fee", awaiting({ enrollmentFeeStatus: "unpaid" })],
  ])("is false for %s", (_label, fields) => {
    expect(isAwaitingSponsorCard(fields, PAYER)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// quoteSponsoredStart: price
// ---------------------------------------------------------------------------
describe("quoteSponsoredStart: price", () => {
  it.each([
    ["monthly", 5000],
    ["biannual", 29000],
    ["annual", 55000],
  ] as Array<[BillingFrequency, number]>)("uses the plan's %s price", (billingFrequency, cents) => {
    const q = quote({ membership: { billingFrequency } });
    expect(q.billingFrequency).toBe(billingFrequency);
    expect(q.duesAmountCents).toBe(cents);
  });

  it("defaults to monthly when the membership has no billing frequency", () => {
    for (const unset of [undefined, null, ""]) {
      const q = quote({ membership: { billingFrequency: unset as unknown as BillingFrequency } });
      expect(q.billingFrequency).toBe("monthly");
      expect(q.duesAmountCents).toBe(5000);
      expect(q.platformFeeDollars).toBe(2);
    }
  });

  it("rounds a fractional dollar price to whole cents", () => {
    const q = quote({ plan: plan({ monthly: 49.99, biannual: 0, annual: 0 }) });
    expect(q.duesAmountCents).toBe(4999);
  });

  it("takes the platform fee for the same frequency as the dues", () => {
    expect(quote({ membership: { billingFrequency: "monthly" } }).platformFeeDollars).toBe(2);
    expect(quote({ membership: { billingFrequency: "biannual" } }).platformFeeDollars).toBe(9);
    expect(quote({ membership: { billingFrequency: "annual" } }).platformFeeDollars).toBe(12);
  });
});

// ---------------------------------------------------------------------------
// quoteSponsoredStart: platform-fee discount and charge amount
// ---------------------------------------------------------------------------
describe("quoteSponsoredStart: fees", () => {
  const withChildDiscount = org({ platformFeeDiscounts: { child: 50 } });

  it("halves the platform fee for a child sponsorship when the org has {child: 50}", () => {
    const q = quote({ membership: { billingFrequency: "biannual" }, payerRelationship: "child", org: withChildDiscount });
    expect(q.platformFeeDollars).toBe(4.5);
  });

  it.each(["spouse", "parent", "sibling", "other", null, undefined])(
    "keeps the full platform fee for relationship %s",
    (payerRelationship) => {
      const q = quote({ payerRelationship, org: withChildDiscount });
      expect(q.platformFeeDollars).toBe(2);
    }
  );

  it("keeps the full platform fee for a child when the org has no child discount", () => {
    expect(quote({ payerRelationship: "child", org: org({ platformFeeDiscounts: {} }) }).platformFeeDollars).toBe(2);
  });

  it("charges dues plus the (discounted) platform fee when the org absorbs Stripe's fee", () => {
    // $50.00 dues + $1.00 platform fee (child discount on $2)
    const q = quote({ payerRelationship: "child", org: withChildDiscount });
    expect(q.chargeAmountCents).toBe(5100);
  });

  it.each([false, true])("chargeAmountCents equals calculateFees for the same inputs (passFeesToMember=%s)", (pass) => {
    for (const billingFrequency of ["monthly", "biannual", "annual"] as const) {
      for (const payerRelationship of ["child", "spouse", null] as const) {
        const o = org({ passFeesToMember: pass, platformFeeDiscounts: { child: 50 } });
        const q = quote({ membership: { billingFrequency }, payerRelationship, org: o });
        const expected = calculateFees(q.duesAmountCents, q.platformFeeDollars, pass);
        expect(q.chargeAmountCents).toBe(expected.chargeAmountCents);
      }
    }
  });

  it("grosses the charge up above dues + fee when the member covers Stripe's fee", () => {
    const q = quote({ org: org({ passFeesToMember: true }) });
    expect(q.chargeAmountCents).toBeGreaterThan(q.duesAmountCents + q.platformFeeDollars * 100);
  });
});

// ---------------------------------------------------------------------------
// quoteSponsoredStart: first-charge timing
// ---------------------------------------------------------------------------
describe("quoteSponsoredStart: first charge", () => {
  it("defers the first charge to a due date more than 48 hours away", () => {
    const q = quote({ membership: { nextPaymentDue: "2027-01-01" } });
    expect(q.trialEnd).toBe(dueTs("2027-01-01"));
    expect(q.firstChargeOn).toBe("2027-01-01");
  });

  it("accepts a due date that carries a time component", () => {
    const q = quote({ membership: { nextPaymentDue: "2027-01-01T08:30:00+00:00" } });
    expect(q.trialEnd).toBe(dueTs("2027-01-01"));
    expect(q.firstChargeOn).toBe("2027-01-01");
  });

  it("charges right away when the due date is in the past", () => {
    const q = quote({ membership: { nextPaymentDue: "2026-11-01" } });
    expect(q.trialEnd).toBeUndefined();
    expect(q.firstChargeOn).toBeNull();
  });

  it("charges right away when the member has no due date", () => {
    const q = quote({ membership: { nextPaymentDue: null } });
    expect(q.trialEnd).toBeUndefined();
    expect(q.firstChargeOn).toBeNull();
  });

  it("charges right away when the due date is less than 48 hours out", () => {
    // 2026-12-21 00:00 UTC is 4 hours after NOW
    const q = quote({ membership: { nextPaymentDue: "2026-12-21" } });
    expect(q.trialEnd).toBeUndefined();
    expect(q.firstChargeOn).toBeNull();
  });

  it("needs strictly more than 48 hours: exactly 48h charges now, one second more defers", () => {
    const due = "2026-12-23";
    const exactly48h = quote({ membership: { nextPaymentDue: due }, nowSeconds: dueTs(due) - 48 * HOUR });
    expect(exactly48h.trialEnd).toBeUndefined();
    expect(exactly48h.firstChargeOn).toBeNull();

    const justOver = quote({ membership: { nextPaymentDue: due }, nowSeconds: dueTs(due) - 48 * HOUR - 1 });
    expect(justOver.trialEnd).toBe(dueTs(due));
    expect(justOver.firstChargeOn).toBe(due);
  });

  it("never lets the trial change the price", () => {
    const now = quote({ membership: { nextPaymentDue: null } });
    const deferred = quote({ membership: { nextPaymentDue: "2027-03-01" } });
    expect(deferred.chargeAmountCents).toBe(now.chargeAmountCents);
    expect(deferred.duesAmountCents).toBe(now.duesAmountCents);
  });
});
