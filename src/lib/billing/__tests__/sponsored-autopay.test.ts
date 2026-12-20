/**
 * Starting auto-pay on a sponsor's card for the members they pay for.
 *
 * What these pin down (this is money code): a sponsor is never charged twice for
 * one member and never charged the wrong amount.
 *  - one lock per membership while the subscription is created
 *  - a subscription already on the payer's customer is linked, never duplicated
 *  - when the site fails to save after Stripe is done, a subscription that has not
 *    charged yet is rolled back; one that has charged is kept so a retry links it
 *  - the price handed to Stripe is the quoted price (relationship discount included)
 *
 * Mocked: Stripe (but calculateFees is the real one), the database services, the
 * Supabase client factory, and the lock (autopay-claim has its own tests).
 * Real: sponsored-autopay-plan, platform-fee and next-due-date.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  state: { stripeConfigured: true },
  stripe: {
    subscriptions: { list: vi.fn(), cancel: vi.fn() },
    customers: { retrieve: vi.fn() },
    setupIntents: { list: vi.fn() },
  },
  createMembershipSubscription: vi.fn(),
  cancelSetupIntent: vi.fn(),
  claimAutoPayStart: vi.fn(),
  releaseAutoPayClaim: vi.fn(),
  membershipsGetById: vi.fn(),
  membershipsUpdate: vi.fn(),
  membersGetById: vi.fn(),
  plansGetById: vi.fn(),
  orgsGetById: vi.fn(),
  invitesGetBySetupIntentId: vi.fn(),
  invitesMarkCanceled: vi.fn(),
  createClientForContext: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/stripe", async () => {
  const actual = await vi.importActual<typeof import("@/lib/stripe")>("@/lib/stripe");
  return {
    calculateFees: actual.calculateFees,
    // A getter so one test can run with Stripe unconfigured (stripe === null).
    get stripe() {
      return h.state.stripeConfigured ? h.stripe : null;
    },
    createMembershipSubscription: h.createMembershipSubscription,
    cancelSetupIntent: h.cancelSetupIntent,
  };
});

vi.mock("@/lib/billing/autopay-claim", () => ({
  claimAutoPayStart: h.claimAutoPayStart,
  releaseAutoPayClaim: h.releaseAutoPayClaim,
}));
vi.mock("@/lib/database/memberships", () => ({
  MembershipsService: { getById: h.membershipsGetById, update: h.membershipsUpdate },
}));
vi.mock("@/lib/database/members", () => ({ MembersService: { getById: h.membersGetById } }));
vi.mock("@/lib/database/plans", () => ({ PlansService: { getById: h.plansGetById } }));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: { getById: h.orgsGetById } }));
vi.mock("@/lib/database/onboarding-invites", () => ({
  OnboardingInvitesService: {
    getBySetupIntentId: h.invitesGetBySetupIntentId,
    markCanceled: h.invitesMarkCanceled,
  },
}));
vi.mock("@/lib/supabase/server", () => ({ createClientForContext: h.createClientForContext }));

import { calculateFees } from "@/lib/stripe";
import {
  startSponsoredAutoPay,
  startAwaitingSponsoredAutoPay,
  listAwaitingSponsored,
  quoteAwaitingSponsored,
  SponsoredAutoPayError,
} from "../sponsored-autopay";
import type { Member, Membership, Organization, PaymentMethodDetails, Plan } from "@/lib/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const ORG_ID = "org_1";
const PAYER = "payer_1";
const CUSTOMER = "cus_payer";
const PM = "pm_1";

/** 2026-12-20 20:00 UTC (noon in Los Angeles). */
const NOW = new Date("2026-12-20T20:00:00Z");
const NOW_S = NOW.getTime() / 1000;

const CLIENT = { name: "route-client" } as unknown as SupabaseClient;
const CONTEXT_CLIENT = { name: "context-client" } as unknown as SupabaseClient;
const CARD = { type: "card", last4: "4242", brand: "visa" } as PaymentMethodDetails;

function membership(overrides: Partial<Membership> = {}): Membership {
  return {
    id: "ms_1",
    organizationId: ORG_ID,
    memberId: "kid_1",
    planId: "plan_1",
    status: "pending",
    billingFrequency: "monthly",
    billingAnniversaryDay: 1,
    enrollmentFeeStatus: "paid",
    nextPaymentDue: null,
    autoPayEnabled: false,
    stripeSubscriptionId: null,
    stripeCustomerId: null,
    subscriptionStatus: null,
    paymentMethod: null,
    payerMemberId: PAYER,
    payerRelationship: null,
    ...overrides,
  } as Membership;
}

function plan(overrides: Partial<Plan> = {}): Plan {
  return {
    id: "plan_1",
    organizationId: ORG_ID,
    name: "Family Plan",
    pricing: { monthly: 50, biannual: 290, annual: 550 },
    ...overrides,
  } as Plan;
}

function org(overrides: Partial<Organization> = {}): Organization {
  return {
    id: ORG_ID,
    timezone: "America/Los_Angeles",
    stripeConnectId: null,
    stripeOnboarded: false,
    platformFees: { monthly: 2, biannual: 9, annual: 12 },
    platformFeeDiscounts: { child: 50 },
    passFeesToMember: false,
    ...overrides,
  } as Organization;
}

function member(overrides: Partial<Member> = {}): Member {
  return { id: "kid_1", organizationId: ORG_ID, firstName: "Ahmad", middleName: null, lastName: "Khan", ...overrides } as Member;
}

function sub(overrides: Record<string, unknown> = {}): Stripe.Subscription {
  return {
    id: "sub_new",
    status: "active",
    created: NOW_S,
    trial_end: null,
    metadata: { membership_id: "ms_1" },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

/** What Stripe's trial_end is for a "YYYY-MM-DD" due date: 00:00 UTC that day. */
const dueTs = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 1000;
};

type StartParams = Parameters<typeof startSponsoredAutoPay>[0];

function start(overrides: Partial<StartParams> = {}) {
  return startSponsoredAutoPay({
    organizationId: ORG_ID,
    membership: membership(),
    payerMemberId: PAYER,
    payerCustomerId: CUSTOMER,
    paymentMethodId: PM,
    paymentMethodDetails: CARD,
    org: org(),
    plan: plan(),
    beneficiary: member(),
    client: CLIENT,
    ...overrides,
  });
}

/** Run to the failure and hand back the error, which must be a SponsoredAutoPayError. */
async function failureOf(promise: Promise<unknown>): Promise<SponsoredAutoPayError> {
  const error = await promise.then(
    () => {
      throw new Error("expected a failure but it succeeded");
    },
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(SponsoredAutoPayError);
  return error as SponsoredAutoPayError;
}

const createArgs = (call = 0) => h.createMembershipSubscription.mock.calls[call][0];
const ledgerArgs = (call = 0) => h.membershipsUpdate.mock.calls[call][0];

/** A Supabase client whose only job is to answer the "which memberships are waiting" query. */
function listClient(rows: Array<{ id: string }> | null, error: { message: string } | null = null) {
  const calls: Array<[string, unknown[]]> = [];
  const query: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "neq"]) {
    query[method] = (...args: unknown[]) => {
      calls.push([method, args]);
      return query;
    };
  }
  query.then = (resolve: (r: unknown) => unknown) => resolve({ data: rows, error });
  const client = {
    from: (table: string) => {
      calls.push(["from", [table]]);
      return query;
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

/** Make these memberships the ones the database says are waiting on the payer. */
function seedAwaiting(...memberships: Membership[]) {
  const byId = new Map(memberships.map((m) => [m.id, m]));
  h.membershipsGetById.mockImplementation(async (id: string) => byId.get(id) ?? null);
  h.membersGetById.mockImplementation(async (id: string) => member({ id }));
  h.plansGetById.mockResolvedValue(plan());
  return listClient(memberships.map((m) => ({ id: m.id })));
}

function fanOut(client: SupabaseClient, overrides: Partial<Parameters<typeof startAwaitingSponsoredAutoPay>[0]> = {}) {
  return startAwaitingSponsoredAutoPay({
    organizationId: ORG_ID,
    payerMemberId: PAYER,
    customerId: CUSTOMER,
    paymentMethodId: PM,
    paymentMethodDetails: CARD,
    client,
    ...overrides,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  h.state.stripeConfigured = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);

  h.claimAutoPayStart.mockResolvedValue(true);
  h.releaseAutoPayClaim.mockResolvedValue(undefined);
  h.createClientForContext.mockResolvedValue(CONTEXT_CLIENT);
  h.stripe.subscriptions.list.mockResolvedValue({ data: [] });
  h.stripe.subscriptions.cancel.mockResolvedValue({});
  h.stripe.setupIntents.list.mockResolvedValue({ data: [] });
  h.stripe.customers.retrieve.mockResolvedValue({ id: CUSTOMER, metadata: { member_id: PAYER } });
  h.createMembershipSubscription.mockImplementation(async (p: { membershipId: string }) => ({
    subscription: sub({ id: `sub_for_${p.membershipId}`, metadata: { membership_id: p.membershipId } }),
  }));
  h.cancelSetupIntent.mockResolvedValue(true);
  h.membershipsUpdate.mockResolvedValue({});
  h.orgsGetById.mockResolvedValue(org());
  h.invitesGetBySetupIntentId.mockResolvedValue(null);
  h.invitesMarkCanceled.mockResolvedValue(undefined);

  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ===========================================================================
// startSponsoredAutoPay
// ===========================================================================
describe("startSponsoredAutoPay: happy path, no future due date", () => {
  it("creates exactly one subscription on the payer's customer and card, charged now", async () => {
    await start();

    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
    expect(createArgs()).toMatchObject({
      customerId: CUSTOMER,
      paymentMethodId: PM,
      membershipId: "ms_1",
      memberId: "kid_1",
      organizationId: ORG_ID,
      payerMemberId: PAYER,
      planName: "Family Plan",
    });
    expect(createArgs().trialEnd).toBeUndefined();
  });

  it("records the subscription on the membership", async () => {
    await start();

    expect(h.membershipsUpdate).toHaveBeenCalledTimes(1);
    const [update, client] = h.membershipsUpdate.mock.calls[0];
    expect(client).toBe(CLIENT);
    expect(update).toMatchObject({
      id: "ms_1",
      payerMemberId: PAYER,
      stripeCustomerId: CUSTOMER,
      stripeSubscriptionId: "sub_for_ms_1",
      autoPayEnabled: true,
      subscriptionStatus: "active",
      paymentMethod: CARD,
    });
    expect(update.billingAnniversaryDay).toBeGreaterThanOrEqual(1);
    expect(update.billingAnniversaryDay).toBeLessThanOrEqual(28);
  });

  it("returns what it started", async () => {
    const result = await start();

    expect(result).toMatchObject({
      membershipId: "ms_1",
      subscriptionId: "sub_for_ms_1",
      subscriptionStatus: "active",
      adopted: false,
    });
    expect(result.quote.duesAmountCents).toBe(5000);
  });

  it("takes the lock, checks Stripe for an existing subscription, creates, saves, then releases, in that order", async () => {
    await start();

    const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0];
    expect(h.claimAutoPayStart).toHaveBeenCalledWith("ms_1", CLIENT);
    expect(h.releaseAutoPayClaim).toHaveBeenCalledWith("ms_1", CLIENT);
    expect(order(h.claimAutoPayStart)).toBeLessThan(order(h.stripe.subscriptions.list));
    expect(order(h.stripe.subscriptions.list)).toBeLessThan(order(h.createMembershipSubscription));
    expect(order(h.createMembershipSubscription)).toBeLessThan(order(h.membershipsUpdate));
    expect(order(h.membershipsUpdate)).toBeLessThan(order(h.releaseAutoPayClaim));
  });

  it("looks for an existing subscription across every status on the payer's customer", async () => {
    await start();

    expect(h.stripe.subscriptions.list).toHaveBeenCalledWith({ customer: CUSTOMER, status: "all", limit: 100 });
  });

  it("counts the billing day from the day the subscription began, in the organization's timezone", async () => {
    // 03:00 UTC on the 16th is 7pm on the 15th in Los Angeles.
    h.createMembershipSubscription.mockResolvedValue({ subscription: sub({ created: Date.parse("2026-12-16T03:00:00Z") / 1000 }) });

    await start();

    expect(ledgerArgs().billingAnniversaryDay).toBe(15);
  });

  it("caps the billing day at 28", async () => {
    h.createMembershipSubscription.mockResolvedValue({ subscription: sub({ created: Date.parse("2026-12-31T20:00:00Z") / 1000 }) });

    await start();

    expect(ledgerArgs().billingAnniversaryDay).toBe(28);
  });
});

describe("startSponsoredAutoPay: what Stripe is asked to charge", () => {
  it("hands Stripe the quoted dues and platform fee, with the child discount applied", async () => {
    const result = await start({
      membership: membership({ billingFrequency: "annual", payerRelationship: "child" }),
      org: org({ passFeesToMember: true }),
    });

    const args = createArgs();
    expect(args.billingFrequency).toBe("annual");
    expect(args.duesAmountCents).toBe(55000);
    expect(args.platformFeeDollars).toBe(6); // $12 annual fee, 50% off for a child
    expect(args.passFeesToMember).toBe(true);
    // What the quote tells the sponsor is what Stripe will bill.
    expect(result.quote.chargeAmountCents).toBe(
      calculateFees(args.duesAmountCents, args.platformFeeDollars, args.passFeesToMember).chargeAmountCents
    );
  });

  it("charges the full platform fee when the member is not a child of the payer", async () => {
    await start({ membership: membership({ billingFrequency: "biannual", payerRelationship: "spouse" }) });

    expect(createArgs().duesAmountCents).toBe(29000);
    expect(createArgs().platformFeeDollars).toBe(9);
  });

  it("lets a relationship passed in override the one on the membership for pricing", async () => {
    await start({ membership: membership({ payerRelationship: "child" }), payerRelationship: "other" });

    expect(createArgs().platformFeeDollars).toBe(2);
  });

  it("falls back to the membership's own relationship for pricing when none is passed in", async () => {
    await start({ membership: membership({ payerRelationship: "child" }) });

    expect(createArgs().platformFeeDollars).toBe(1);
  });

  it("names the beneficiary, middle name included, so the payer can tell the subscriptions apart", async () => {
    await start({ beneficiary: member({ firstName: "Ahmad", middleName: "Ali", lastName: "Khan" }) });
    expect(createArgs().payerForMemberName).toBe("Ahmad Ali Khan");

    h.createMembershipSubscription.mockClear();
    await start({ beneficiary: member({ firstName: "Ahmad", middleName: null, lastName: "Khan" }) });
    expect(createArgs().payerForMemberName).toBe("Ahmad Khan");
  });

  it("routes the money to the Connect account only when the organization is onboarded", async () => {
    await start({ org: org({ stripeConnectId: "acct_1", stripeOnboarded: true }) });
    expect(createArgs().stripeConnectAccountId).toBe("acct_1");
    expect(createArgs().stripeConnectOnboarded).toBe(true);

    h.createMembershipSubscription.mockClear();
    await start({ org: org({ stripeConnectId: "acct_1", stripeOnboarded: false }) });
    expect(createArgs().stripeConnectAccountId).toBeUndefined();
    expect(createArgs().stripeConnectOnboarded).toBe(false);
  });
});

describe("startSponsoredAutoPay: a future due date", () => {
  const due = "2027-03-15";

  it("defers the first charge to the member's due date", async () => {
    const result = await start({ membership: membership({ nextPaymentDue: due }) });

    expect(createArgs().trialEnd).toBe(dueTs(due));
    expect(result.quote.firstChargeOn).toBe(due);
  });

  it("saves the ledger status as trialing when Stripe says the subscription is trialing", async () => {
    h.createMembershipSubscription.mockResolvedValue({
      subscription: sub({ status: "trialing", trial_end: dueTs(due) }),
    });

    const result = await start({ membership: membership({ nextPaymentDue: due }) });

    expect(ledgerArgs().subscriptionStatus).toBe("trialing");
    expect(result.subscriptionStatus).toBe("trialing");
  });

  it("saves the ledger status from what Stripe actually created, not from what was requested", async () => {
    h.createMembershipSubscription.mockResolvedValue({ subscription: sub({ status: "active" }) });

    await start({ membership: membership({ nextPaymentDue: due }) });

    expect(ledgerArgs().subscriptionStatus).toBe("active");
  });

  it("charges now when the due date is in the past", async () => {
    await start({ membership: membership({ nextPaymentDue: "2026-11-01" }) });

    expect(createArgs().trialEnd).toBeUndefined();
  });

  it("charges now when the due date is under 48 hours away", async () => {
    await start({ membership: membership({ nextPaymentDue: "2026-12-21" }) });

    expect(createArgs().trialEnd).toBeUndefined();
  });

  // Regression: the day was once read off trial_end in the organization's
  // timezone. trial_end is 00:00 UTC on the due date, which in Los Angeles is the
  // afternoon before, so a member due Jan 1 was stored as billing on the 28th.
  it.each([
    ["2027-03-15", 15],
    ["2027-01-01", 1],
  ])("counts the billing day from the member's due date %s (day %i)", async (nextPaymentDue, day) => {
    h.createMembershipSubscription.mockResolvedValue({
      subscription: sub({ status: "trialing", trial_end: dueTs(nextPaymentDue) }),
    });

    await start({ membership: membership({ nextPaymentDue }) });

    expect(ledgerArgs().billingAnniversaryDay).toBe(day);
  });
});

describe("startSponsoredAutoPay: the lock", () => {
  it("throws 'busy' without touching Stripe or the ledger when another request holds the lock", async () => {
    h.claimAutoPayStart.mockResolvedValue(false);

    const error = await failureOf(start());

    expect(error.stage).toBe("busy");
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(h.membershipsUpdate).not.toHaveBeenCalled();
  });

  it("does not release a lock it never held", async () => {
    h.claimAutoPayStart.mockResolvedValue(false);

    await failureOf(start());

    expect(h.releaseAutoPayClaim).not.toHaveBeenCalled();
  });

  it("fails without touching Stripe when the lock cannot be taken at all, and not as a precondition", async () => {
    h.claimAutoPayStart.mockRejectedValue(new Error("db down"));

    const error = await failureOf(start());

    expect(error.stage).not.toBe("precondition"); // retryable, unlike a precondition
    expect(h.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    expect(h.membershipsUpdate).not.toHaveBeenCalled();
  });

  it("takes the lock on the route's client when given one, otherwise on the request's client", async () => {
    await start();
    expect(h.claimAutoPayStart).toHaveBeenLastCalledWith("ms_1", CLIENT);
    expect(h.createClientForContext).not.toHaveBeenCalled();

    await start({ client: undefined });
    expect(h.claimAutoPayStart).toHaveBeenLastCalledWith("ms_1", CONTEXT_CLIENT);
    expect(h.releaseAutoPayClaim).toHaveBeenLastCalledWith("ms_1", CONTEXT_CLIENT);
    expect(h.membershipsUpdate).toHaveBeenLastCalledWith(expect.anything(), undefined);
  });

  it("two simultaneous starts for one membership create one subscription", async () => {
    h.claimAutoPayStart.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const [a, b] = await Promise.allSettled([start(), start()]);

    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
    expect((b as PromiseRejectedResult).reason).toMatchObject({ stage: "busy" });
  });
});

describe("startSponsoredAutoPay: a subscription already on the payer's customer", () => {
  it.each(["active", "trialing", "past_due", "incomplete", "unpaid", "paused"] as const)(
    "links a %s subscription for this membership instead of creating another",
    async (status) => {
      h.stripe.subscriptions.list.mockResolvedValue({ data: [sub({ id: "sub_existing", status })] });

      const result = await start();

      expect(h.createMembershipSubscription).not.toHaveBeenCalled();
      expect(result).toMatchObject({ adopted: true, subscriptionId: "sub_existing", subscriptionStatus: status });
      expect(ledgerArgs()).toMatchObject({
        id: "ms_1",
        stripeSubscriptionId: "sub_existing",
        stripeCustomerId: CUSTOMER,
        autoPayEnabled: true,
      });
      expect(h.releaseAutoPayClaim).toHaveBeenCalledWith("ms_1", CLIENT);
    }
  );

  it.each(["canceled", "incomplete_expired"] as const)(
    "does not link a %s subscription: a new one is created",
    async (status) => {
      h.stripe.subscriptions.list.mockResolvedValue({ data: [sub({ id: "sub_dead", status })] });

      const result = await start();

      expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
      expect(result.adopted).toBe(false);
      expect(result.subscriptionId).toBe("sub_for_ms_1");
      expect(ledgerArgs().stripeSubscriptionId).not.toBe("sub_dead");
    }
  );

  it("ignores live subscriptions that belong to other memberships on the same customer", async () => {
    h.stripe.subscriptions.list.mockResolvedValue({
      data: [
        sub({ id: "sub_sibling", status: "active", metadata: { membership_id: "ms_other" } }),
        sub({ id: "sub_bare", status: "active", metadata: {} }),
      ],
    });

    const result = await start();

    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
    expect(result.adopted).toBe(false);
  });

  it("picks this membership's live subscription out of a mixed list", async () => {
    h.stripe.subscriptions.list.mockResolvedValue({
      data: [
        sub({ id: "sub_sibling", status: "active", metadata: { membership_id: "ms_other" } }),
        sub({ id: "sub_dead", status: "canceled" }),
        sub({ id: "sub_mine", status: "active" }),
      ],
    });

    const result = await start();

    expect(result.subscriptionId).toBe("sub_mine");
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
  });

  it("records a linked trialing subscription as trialing", async () => {
    h.stripe.subscriptions.list.mockResolvedValue({
      data: [sub({ id: "sub_existing", status: "trialing", trial_end: dueTs("2027-02-10") })],
    });

    await start();

    expect(ledgerArgs().subscriptionStatus).toBe("trialing");
  });

  it("is what makes a retry safe: Stripe charged but the save failed, the second attempt links and does not charge again", async () => {
    const charged = sub({ id: "sub_charged", status: "active" });
    h.createMembershipSubscription.mockResolvedValue({ subscription: charged });
    h.membershipsUpdate.mockRejectedValueOnce(new Error("db blip")).mockRejectedValueOnce(new Error("db blip"));

    const first = await failureOf(start());
    expect(first.stage).toBe("ledger");

    // Stripe now has the subscription; the site does not know about it yet.
    h.stripe.subscriptions.list.mockResolvedValue({ data: [charged] });
    const second = await start();

    expect(second).toMatchObject({ adopted: true, subscriptionId: "sub_charged" });
    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
  });
});

describe("startSponsoredAutoPay: Stripe refuses", () => {
  it("fails at stage 'stripe', saves nothing, and releases the lock", async () => {
    h.createMembershipSubscription.mockRejectedValue(new Error("Your card was declined."));

    const error = await failureOf(start());

    expect(error.stage).toBe("stripe");
    expect(error.message).toContain("Your card was declined.");
    expect(h.membershipsUpdate).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(h.releaseAutoPayClaim).toHaveBeenCalledWith("ms_1", CLIENT);
  });

  it("still reports stage 'stripe' when what was thrown is not an Error", async () => {
    h.createMembershipSubscription.mockRejectedValue("nope");

    const error = await failureOf(start());

    expect(error.stage).toBe("stripe");
    expect(error.message).toContain("Failed to create subscription");
  });

  it("releases the lock when listing existing subscriptions blows up, and creates nothing", async () => {
    h.stripe.subscriptions.list.mockRejectedValue(new Error("Stripe is down"));

    await expect(start()).rejects.toThrow("Stripe is down");

    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    expect(h.membershipsUpdate).not.toHaveBeenCalled();
    expect(h.releaseAutoPayClaim).toHaveBeenCalledWith("ms_1", CLIENT);
  });
});

describe("startSponsoredAutoPay: the site cannot save what Stripe created", () => {
  const trialing = () => sub({ id: "sub_trial", status: "trialing", trial_end: dueTs("2027-03-15") });
  const trialingMembership = () => membership({ nextPaymentDue: "2027-03-15" });

  it("cancels a subscription it created that has not charged yet, and fails at stage 'ledger'", async () => {
    h.createMembershipSubscription.mockResolvedValue({ subscription: trialing() });
    h.membershipsUpdate.mockRejectedValue(new Error("db down"));

    const error = await failureOf(start({ membership: trialingMembership() }));

    expect(error.stage).toBe("ledger");
    expect(h.membershipsUpdate).toHaveBeenCalledTimes(2);
    expect(h.stripe.subscriptions.cancel).toHaveBeenCalledTimes(1);
    expect(h.stripe.subscriptions.cancel).toHaveBeenCalledWith("sub_trial");
    expect(h.releaseAutoPayClaim).toHaveBeenCalledWith("ms_1", CLIENT);
  });

  it("still reports 'ledger' when the rollback cancel itself fails", async () => {
    h.createMembershipSubscription.mockResolvedValue({ subscription: trialing() });
    h.membershipsUpdate.mockRejectedValue(new Error("db down"));
    h.stripe.subscriptions.cancel.mockRejectedValue(new Error("cancel failed"));

    const error = await failureOf(start({ membership: trialingMembership() }));

    expect(error.stage).toBe("ledger");
    expect(h.releaseAutoPayClaim).toHaveBeenCalled();
  });

  it("keeps a subscription that has already charged: cancelling would keep the money and lose the subscription", async () => {
    h.createMembershipSubscription.mockResolvedValue({ subscription: sub({ id: "sub_charged", status: "active" }) });
    h.membershipsUpdate.mockRejectedValue(new Error("db down"));

    const error = await failureOf(start());

    expect(error.stage).toBe("ledger");
    expect(h.membershipsUpdate).toHaveBeenCalledTimes(2);
    expect(h.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(h.releaseAutoPayClaim).toHaveBeenCalledWith("ms_1", CLIENT);
  });

  it("retries the save once and succeeds quietly when the second try works", async () => {
    h.createMembershipSubscription.mockResolvedValue({ subscription: trialing() });
    h.membershipsUpdate.mockRejectedValueOnce(new Error("blip")).mockResolvedValueOnce({});

    const result = await start({ membership: trialingMembership() });

    expect(result.subscriptionId).toBe("sub_trial");
    expect(h.membershipsUpdate).toHaveBeenCalledTimes(2);
    expect(h.stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it("never cancels a subscription it linked rather than created, even one that is still trialing", async () => {
    h.stripe.subscriptions.list.mockResolvedValue({ data: [trialing()] });
    h.membershipsUpdate.mockRejectedValue(new Error("db down"));

    const error = await failureOf(start({ membership: trialingMembership() }));

    expect(error.stage).toBe("ledger");
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it("writes the same update on both tries", async () => {
    h.membershipsUpdate.mockRejectedValue(new Error("db down"));

    await failureOf(start());

    expect(ledgerArgs(0)).toEqual(ledgerArgs(1));
  });
});

describe("startSponsoredAutoPay: preconditions", () => {
  async function expectPrecondition(overrides: Partial<StartParams>) {
    const error = await failureOf(start(overrides));

    expect(error.stage).toBe("precondition");
    expect(h.claimAutoPayStart).not.toHaveBeenCalled();
    expect(h.releaseAutoPayClaim).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    expect(h.membershipsUpdate).not.toHaveBeenCalled();
    return error;
  }

  it("refuses a membership that already has a subscription", async () => {
    await expectPrecondition({ membership: membership({ stripeSubscriptionId: "sub_old" }) });
  });

  it("refuses to make a member their own payer", async () => {
    await expectPrecondition({ membership: membership({ memberId: PAYER }) });
  });

  it("refuses a membership from a different organization", async () => {
    await expectPrecondition({ membership: membership({ organizationId: "org_other" }) });
  });

  it("refuses when Stripe is not configured", async () => {
    h.state.stripeConfigured = false;

    await expectPrecondition({});
  });

  it("refuses when the plan cannot be found", async () => {
    h.plansGetById.mockResolvedValue(null);

    await expectPrecondition({ plan: undefined });

    expect(h.plansGetById).toHaveBeenCalledWith("plan_1", CLIENT);
  });

  it("refuses when the beneficiary cannot be found", async () => {
    h.membersGetById.mockResolvedValue(null);

    await expectPrecondition({ beneficiary: undefined });

    expect(h.membersGetById).toHaveBeenCalledWith("kid_1", CLIENT);
  });

  it("looks up the plan and the beneficiary itself when the caller did not pass them", async () => {
    h.plansGetById.mockResolvedValue(plan({ name: "Looked-up Plan" }));
    h.membersGetById.mockResolvedValue(member({ firstName: "Looked", lastName: "Up" }));

    await start({ plan: undefined, beneficiary: undefined });

    expect(createArgs()).toMatchObject({ planName: "Looked-up Plan", payerForMemberName: "Looked Up" });
  });

  it("does not look them up when the caller passed them", async () => {
    await start();

    expect(h.plansGetById).not.toHaveBeenCalled();
    expect(h.membersGetById).not.toHaveBeenCalled();
  });
});

describe("startSponsoredAutoPay: payerRelationship on the ledger", () => {
  it("leaves it out of the update when not given, so the relationship already on the row survives", async () => {
    await start({ membership: membership({ payerRelationship: "child" }) });

    expect("payerRelationship" in ledgerArgs()).toBe(false);
  });

  it("writes null when explicitly cleared", async () => {
    await start({ payerRelationship: null });

    expect(ledgerArgs().payerRelationship).toBeNull();
  });

  it("writes the relationship when given", async () => {
    await start({ payerRelationship: "child" });

    expect(ledgerArgs().payerRelationship).toBe("child");
  });
});

// ===========================================================================
// listAwaitingSponsored
// ===========================================================================
describe("listAwaitingSponsored", () => {
  it("returns each waiting membership with its member and plan", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_a", memberId: "kid_a" }), membership({ id: "ms_b", memberId: "kid_b" }));

    const result = await listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client });

    expect(result.map((r) => r.membership.id)).toEqual(["ms_a", "ms_b"]);
    expect(result.map((r) => r.member.id)).toEqual(["kid_a", "kid_b"]);
    expect(result[0].plan.id).toBe("plan_1");
  });

  it("asks the database only for this payer's uncancelled memberships with no subscription, in this organization", async () => {
    const { client, calls } = seedAwaiting();

    await listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client });

    expect(calls).toEqual([
      ["from", ["memberships"]],
      ["select", ["id"]],
      ["eq", ["organization_id", ORG_ID]],
      ["eq", ["payer_member_id", PAYER]],
      ["is", ["stripe_subscription_id", null]],
      ["neq", ["status", "cancelled"]],
    ]);
  });

  it.each([
    ["an unpaid enrollment fee", { enrollmentFeeStatus: "unpaid" }],
    ["an ended subscription", { subscriptionStatus: "canceled" }],
    ["auto-pay already on", { autoPayEnabled: true }],
    ["a cancelled membership", { status: "cancelled" }],
    ["a different payer", { payerMemberId: "payer_2" }],
  ] as Array<[string, Partial<Membership>]>)("skips a row with %s", async (_label, blocked) => {
    const { client } = seedAwaiting(membership({ id: "ms_ok" }), membership({ id: "ms_blocked", ...blocked }));

    const result = await listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client });

    expect(result.map((r) => r.membership.id)).toEqual(["ms_ok"]);
  });

  it("never lists the payer's own membership, even if a bad row says they pay for themselves", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_self", memberId: PAYER }));

    const result = await listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client });

    expect(result).toEqual([]);
  });

  it("skips the excluded membership without even loading it", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_a" }), membership({ id: "ms_b" }));

    const result = await listAwaitingSponsored({
      organizationId: ORG_ID,
      payerMemberId: PAYER,
      excludeMembershipId: "ms_a",
      client,
    });

    expect(result.map((r) => r.membership.id)).toEqual(["ms_b"]);
    expect(h.membershipsGetById).not.toHaveBeenCalledWith("ms_a", expect.anything());
  });

  it("skips a membership whose member or plan is gone", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_a", memberId: "kid_gone" }), membership({ id: "ms_b", planId: "plan_gone" }), membership({ id: "ms_c" }));
    h.membersGetById.mockImplementation(async (id: string) => (id === "kid_gone" ? null : member({ id })));
    h.plansGetById.mockImplementation(async (id: string) => (id === "plan_gone" ? null : plan()));

    const result = await listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client });

    expect(result.map((r) => r.membership.id)).toEqual(["ms_c"]);
  });

  it("skips a row that no longer exists when it is loaded", async () => {
    const { client } = listClient([{ id: "ms_vanished" }]);
    h.membershipsGetById.mockResolvedValue(null);

    await expect(listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client })).resolves.toEqual([]);
  });

  it("throws when the query fails", async () => {
    const { client } = listClient(null, { message: "query failed" });

    await expect(listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client })).rejects.toMatchObject({
      message: "query failed",
    });
  });

  it("returns nothing when the query returns no rows", async () => {
    const { client } = listClient(null);

    await expect(listAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, client })).resolves.toEqual([]);
  });
});

// ===========================================================================
// quoteAwaitingSponsored
// ===========================================================================
describe("quoteAwaitingSponsored", () => {
  it("quotes each waiting member at their own plan price, with the child discount from their own relationship", async () => {
    const { client } = seedAwaiting(
      membership({ id: "ms_kid", memberId: "kid_1", payerRelationship: "child", billingFrequency: "biannual" }),
      membership({ id: "ms_spouse", memberId: "spouse_1", payerRelationship: "spouse", billingFrequency: "biannual" }),
      membership({ id: "ms_blocked", enrollmentFeeStatus: "unpaid" })
    );
    h.membersGetById.mockImplementation(async (id: string) => member({ id, firstName: id === "kid_1" ? "Ahmad" : "Fatima", lastName: "Khan" }));

    const quotes = await quoteAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, org: org(), client });

    expect(quotes.map((q) => q.membershipId)).toEqual(["ms_kid", "ms_spouse"]);
    expect(quotes.map((q) => q.memberName)).toEqual(["Ahmad Khan", "Fatima Khan"]);
    expect(quotes[0].planName).toBe("Family Plan");
    expect(quotes[0].quote).toMatchObject({ billingFrequency: "biannual", duesAmountCents: 29000, platformFeeDollars: 4.5 });
    expect(quotes[1].quote).toMatchObject({ duesAmountCents: 29000, platformFeeDollars: 9 });
    expect(quotes[0].quote.chargeAmountCents).toBe(calculateFees(29000, 4.5, false).chargeAmountCents);
  });

  it("quotes the same price startSponsoredAutoPay then sends to Stripe", async () => {
    const m = membership({ payerRelationship: "child", billingFrequency: "annual", nextPaymentDue: "2027-03-15" });
    const { client } = seedAwaiting(m);

    const [quoted] = await quoteAwaitingSponsored({ organizationId: ORG_ID, payerMemberId: PAYER, org: org(), client });
    await start({ membership: m });

    const args = createArgs();
    expect(quoted.quote).toMatchObject({
      duesAmountCents: args.duesAmountCents,
      platformFeeDollars: args.platformFeeDollars,
      billingFrequency: args.billingFrequency,
      trialEnd: args.trialEnd,
    });
  });
});

// ===========================================================================
// startAwaitingSponsoredAutoPay
// ===========================================================================
describe("startAwaitingSponsoredAutoPay", () => {
  it("makes no Stripe calls at all when nothing is waiting on the payer", async () => {
    const { client } = seedAwaiting();

    const result = await fanOut(client);

    expect(result).toEqual({ started: [], failed: [] });
    expect(h.stripe.customers.retrieve).not.toHaveBeenCalled();
    expect(h.stripe.subscriptions.list).not.toHaveBeenCalled();
    expect(h.stripe.setupIntents.list).not.toHaveBeenCalled();
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    expect(h.cancelSetupIntent).not.toHaveBeenCalled();
    expect(h.orgsGetById).not.toHaveBeenCalled();
  });

  it("does nothing when Stripe is not configured", async () => {
    h.state.stripeConfigured = false;
    const { client } = seedAwaiting(membership());

    const result = await fanOut(client);

    expect(result).toEqual({ started: [], failed: [] });
    expect(h.claimAutoPayStart).not.toHaveBeenCalled();
  });

  it("starts nothing when the customer belongs to a different member than the payer", async () => {
    h.stripe.customers.retrieve.mockResolvedValue({ id: CUSTOMER, metadata: { member_id: "kid_1" } });
    const { client } = seedAwaiting(membership());

    const result = await fanOut(client);

    expect(result).toEqual({ started: [], failed: [] });
    expect(h.claimAutoPayStart).not.toHaveBeenCalled();
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    expect(h.membershipsUpdate).not.toHaveBeenCalled();
    expect(h.stripe.setupIntents.list).not.toHaveBeenCalled();
  });

  it("starts nothing when the customer has been deleted", async () => {
    h.stripe.customers.retrieve.mockResolvedValue({ id: CUSTOMER, deleted: true });
    const { client } = seedAwaiting(membership());

    const result = await fanOut(client);

    expect(result).toEqual({ started: [], failed: [] });
    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
  });

  it("throws when the organization cannot be found, before starting anything", async () => {
    h.orgsGetById.mockResolvedValue(null);
    const { client } = seedAwaiting(membership());

    await expect(fanOut(client)).rejects.toThrow(/Organization org_1 not found/);

    expect(h.createMembershipSubscription).not.toHaveBeenCalled();
  });

  it("starts every waiting membership on the payer's own customer and card", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_a", memberId: "kid_a" }), membership({ id: "ms_b", memberId: "kid_b" }));

    const result = await fanOut(client);

    expect(result.failed).toEqual([]);
    expect(result.started.map((s) => s.membershipId)).toEqual(["ms_a", "ms_b"]);
    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(2);
    for (const [args] of h.createMembershipSubscription.mock.calls) {
      expect(args).toMatchObject({ customerId: CUSTOMER, paymentMethodId: PM, payerMemberId: PAYER });
    }
    expect(h.claimAutoPayStart).toHaveBeenCalledWith("ms_a", client);
    expect(h.claimAutoPayStart).toHaveBeenCalledWith("ms_b", client);
  });

  it("does not stop at the first failure: a failed member is reported and the next one still starts", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_a", memberId: "kid_a" }), membership({ id: "ms_b", memberId: "kid_b" }));
    h.createMembershipSubscription.mockRejectedValueOnce(new Error("card declined"));

    const result = await fanOut(client);

    expect(result.started).toHaveLength(1);
    expect(result.started[0].membershipId).toBe("ms_b");
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ membershipId: "ms_a", stage: "stripe" });
    expect(result.failed[0].error).toContain("card declined");
    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(2);
  });

  it("reports a membership another request is already starting as 'busy' and carries on", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_a", memberId: "kid_a" }), membership({ id: "ms_b", memberId: "kid_b" }));
    h.claimAutoPayStart.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const result = await fanOut(client);

    expect(result.failed).toMatchObject([{ membershipId: "ms_a", stage: "busy" }]);
    expect(result.started.map((s) => s.membershipId)).toEqual(["ms_b"]);
  });

  it("labels a failure that is not a SponsoredAutoPayError as 'unknown'", async () => {
    const { client } = seedAwaiting(membership());
    h.stripe.subscriptions.list.mockRejectedValue(new Error("socket hang up"));

    const result = await fanOut(client);

    expect(result.failed).toMatchObject([{ membershipId: "ms_1", stage: "unknown", error: "socket hang up" }]);
    expect(h.releaseAutoPayClaim).toHaveBeenCalledWith("ms_1", client);
  });

  it("never starts the excluded membership, and still starts the others", async () => {
    const { client } = seedAwaiting(membership({ id: "ms_link", memberId: "kid_a" }), membership({ id: "ms_other", memberId: "kid_b" }));

    const result = await fanOut(client, { excludeMembershipId: "ms_link" });

    expect(result.started.map((s) => s.membershipId)).toEqual(["ms_other"]);
    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
    expect(createArgs().membershipId).toBe("ms_other");
    expect(h.claimAutoPayStart).not.toHaveBeenCalledWith("ms_link", expect.anything());
  });

  it("is safe to run twice for one card save: a membership that already has a subscription is not started again", async () => {
    const m = membership();
    const first = seedAwaiting(m);
    await fanOut(first.client);
    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);

    // The second run finds no waiting memberships: the ledger now has the subscription.
    const second = seedAwaiting(membership({ stripeSubscriptionId: "sub_for_ms_1", autoPayEnabled: true }));
    const result = await fanOut(second.client);

    expect(result.started).toEqual([]);
    expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
  });

  describe("retiring the sponsor's old setup links", () => {
    const intent = (id: string, status: string, membershipId?: string) => ({
      id,
      status,
      metadata: membershipId ? { membership_id: membershipId } : {},
    });

    it("cancels pending setup links for a started membership and leaves everything else alone", async () => {
      const { client } = seedAwaiting(membership({ id: "ms_1" }));
      h.stripe.setupIntents.list.mockResolvedValue({
        data: [
          intent("seti_open", "requires_payment_method", "ms_1"),
          intent("seti_action", "requires_action", "ms_1"),
          intent("seti_confirm", "requires_confirmation", "ms_1"),
          intent("seti_other_member", "requires_payment_method", "ms_other"),
          intent("seti_no_metadata", "requires_payment_method"),
          intent("seti_succeeded", "succeeded", "ms_1"),
          intent("seti_canceled", "canceled", "ms_1"),
          intent("seti_processing", "processing", "ms_1"),
        ],
      });

      await fanOut(client);

      expect(h.stripe.setupIntents.list).toHaveBeenCalledWith({ customer: CUSTOMER, limit: 100 });
      expect(h.cancelSetupIntent.mock.calls.map(([id]) => id)).toEqual(["seti_open", "seti_action", "seti_confirm"]);
    });

    it("leaves the setup link of a membership that failed to start, so the sponsor can still use it", async () => {
      const { client } = seedAwaiting(membership({ id: "ms_a", memberId: "kid_a" }), membership({ id: "ms_b", memberId: "kid_b" }));
      h.createMembershipSubscription.mockRejectedValueOnce(new Error("declined"));
      h.stripe.setupIntents.list.mockResolvedValue({
        data: [intent("seti_a", "requires_payment_method", "ms_a"), intent("seti_b", "requires_payment_method", "ms_b")],
      });

      await fanOut(client);

      expect(h.cancelSetupIntent.mock.calls.map(([id]) => id)).toEqual(["seti_b"]);
    });

    it("does not even list setup links when nothing started", async () => {
      const { client } = seedAwaiting(membership());
      h.createMembershipSubscription.mockRejectedValue(new Error("declined"));

      const result = await fanOut(client);

      expect(result.started).toEqual([]);
      expect(h.stripe.setupIntents.list).not.toHaveBeenCalled();
      expect(h.cancelSetupIntent).not.toHaveBeenCalled();
    });

    it("closes the matching onboarding invite when it is still pending, and only then", async () => {
      const { client } = seedAwaiting(membership({ id: "ms_1" }));
      h.stripe.setupIntents.list.mockResolvedValue({
        data: [
          intent("seti_pending", "requires_payment_method", "ms_1"),
          intent("seti_used", "requires_payment_method", "ms_1"),
          intent("seti_no_invite", "requires_payment_method", "ms_1"),
        ],
      });
      h.invitesGetBySetupIntentId.mockImplementation(async (id: string) => {
        if (id === "seti_pending") return { id: "inv_1", status: "pending" };
        if (id === "seti_used") return { id: "inv_2", status: "completed" };
        return null;
      });

      await fanOut(client);

      expect(h.invitesMarkCanceled).toHaveBeenCalledTimes(1);
      expect(h.invitesMarkCanceled).toHaveBeenCalledWith("inv_1", client);
    });

    it("keeps going when closing one invite fails", async () => {
      const { client } = seedAwaiting(membership({ id: "ms_1" }));
      h.stripe.setupIntents.list.mockResolvedValue({
        data: [intent("seti_1", "requires_payment_method", "ms_1"), intent("seti_2", "requires_payment_method", "ms_1")],
      });
      h.invitesGetBySetupIntentId.mockRejectedValueOnce(new Error("invite lookup failed"));

      await fanOut(client);

      expect(h.cancelSetupIntent.mock.calls.map(([id]) => id)).toEqual(["seti_1", "seti_2"]);
    });

    it("never undoes a started subscription when the cleanup itself fails", async () => {
      const { client } = seedAwaiting(membership({ id: "ms_1" }));
      h.stripe.setupIntents.list.mockRejectedValue(new Error("stripe list failed"));

      const result = await fanOut(client);

      expect(result.started.map((s) => s.membershipId)).toEqual(["ms_1"]);
      expect(result.failed).toEqual([]);
      expect(h.stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });
  });
});
