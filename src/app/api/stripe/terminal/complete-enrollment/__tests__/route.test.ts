/**
 * Terminal complete-enrollment: one charge, fulfilled exactly once.
 *
 * Regression suite for Nov 2026: the enroll page's overlapping poll ticks
 * called this route three times for a single $507.01 charge. The member got
 * three subscriptions, three payment rows and 36 months credited instead of 12.
 * A second incident: a member who already had a subscription paid in person
 * and ended up with two, billed twice a month.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ---------------------------------------------------------------------------
// Hoisted state + mocks
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const payments: Row[] = [];
  const order: string[] = [];
  let seq = 0;

  /** Minimal in-memory stand-in for the payments table, including the unique claim index. */
  class Query {
    private op: "select" | "insert" | "update" | "delete" = "select";
    private filters: Array<(r: Row) => boolean> = [];
    private payload: Row = {};
    private max: number | null = null;

    select() { return this; }
    insert(row: Row) { this.op = "insert"; this.payload = row; return this; }
    update(patch: Row) { this.op = "update"; this.payload = patch; return this; }
    delete() { this.op = "delete"; return this; }
    eq(col: string, val: unknown) { this.filters.push((r) => r[col] === val); return this; }
    lt(col: string, val: string) { this.filters.push((r) => String(r[col]) < val); return this; }
    order() { return this; } // rows are kept in insertion order
    limit(n: number) { this.max = n; return this; }

    private async run(): Promise<{ data: Row[] | null; error: { code?: string; message: string } | null }> {
      await Promise.resolve(); // real queries are async: let concurrent requests interleave
      const matches = (r: Row) => this.filters.every((f) => f(r));
      const now = new Date().toISOString();

      if (this.op === "insert") {
        const row = this.payload;
        // payments_terminal_dues_pi_key
        const clash =
          row.type === "dues" &&
          row.stripe_payment_method_type === "card_present" &&
          payments.some(
            (r) =>
              r.type === "dues" &&
              r.stripe_payment_method_type === "card_present" &&
              r.stripe_payment_intent_id === row.stripe_payment_intent_id
          );
        if (clash) {
          return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
        }
        const stored = { id: `pay_${++seq}`, created_at: now, updated_at: now, ...row };
        payments.push(stored);
        return { data: [stored], error: null };
      }

      if (this.op === "update") {
        const hit = payments.filter(matches);
        for (const r of hit) Object.assign(r, this.payload, { updated_at: now }); // updated_at trigger
        return { data: hit, error: null };
      }

      if (this.op === "delete") {
        const hit = payments.filter(matches);
        for (const r of hit) payments.splice(payments.indexOf(r), 1);
        return { data: hit, error: null };
      }

      const rows = payments.filter(matches);
      return { data: this.max === null ? rows : rows.slice(0, this.max), error: null };
    }

    async single() {
      const { data, error } = await this.run();
      return { data: data?.[0] ?? null, error };
    }
    async maybeSingle() {
      const { data, error } = await this.run();
      return { data: data?.[0] ?? null, error };
    }
    then<T>(resolve: (v: { data: Row[] | null; error: { code?: string; message: string } | null }) => T) {
      return this.run().then(resolve);
    }
  }

  return {
    payments,
    order,
    resetSeq: () => { seq = 0; },
    supabase: { from: (table: string) => { if (table !== "payments") throw new Error(`unexpected table ${table}`); return new Query(); } },
    getOrganizationId: vi.fn(),
    membershipsGetById: vi.fn(),
    membershipsUpdate: vi.fn(),
    membersGetById: vi.fn(),
    plansGetById: vi.fn(),
    orgsGetById: vi.fn(),
    piRetrieve: vi.fn(),
    pmAttach: vi.fn(),
    customersUpdate: vi.fn(),
    getOrCreateStripeCustomer: vi.fn(),
    createMembershipSubscription: vi.fn(),
    retireMembershipSubscriptions: vi.fn(),
    getReusablePaymentMethod: vi.fn(),
    settlePayment: vi.fn(),
    generateAdHocInvoiceMetadata: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status || 200 }),
  },
}));

vi.mock("@/lib/auth/get-organization-id", () => ({ getOrganizationId: h.getOrganizationId }));
vi.mock("@/lib/database/memberships", () => ({
  MembershipsService: { getById: h.membershipsGetById, update: h.membershipsUpdate },
}));
vi.mock("@/lib/database/members", () => ({ MembersService: { getById: h.membersGetById } }));
vi.mock("@/lib/database/plans", () => ({ PlansService: { getById: h.plansGetById } }));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: { getById: h.orgsGetById } }));
vi.mock("@/lib/supabase/server", () => ({ createServiceRoleClient: () => h.supabase }));
vi.mock("@/lib/billing/platform-fee", () => ({ resolvePlatformFee: () => 12 }));
vi.mock("@/lib/stripe/terminal", () => ({ getReusablePaymentMethod: h.getReusablePaymentMethod }));
vi.mock("@/lib/billing/engine", () => ({ settlePayment: h.settlePayment }));
vi.mock("@/lib/billing/invoice-generator", () => ({
  generateAdHocInvoiceMetadata: h.generateAdHocInvoiceMetadata,
  getTodayInOrgTimezone: () => "2026-12-09",
}));
vi.mock("@/lib/stripe", () => ({
  isStripeConfigured: () => true,
  stripe: {
    paymentIntents: { retrieve: h.piRetrieve },
    paymentMethods: { attach: h.pmAttach },
    customers: { update: h.customersUpdate },
  },
  getOrCreateStripeCustomer: h.getOrCreateStripeCustomer,
  createMembershipSubscription: h.createMembershipSubscription,
  retireMembershipSubscriptions: h.retireMembershipSubscriptions,
  enrollmentPassesFeesFromMetadata: () => false,
  calculateFees: (baseCents: number, platformFeeDollars: number) => ({
    chargeAmountCents: baseCents + platformFeeDollars * 100 + 1501,
    netAmountCents: baseCents,
    breakdown: {
      stripeFee: 15.01,
      platformFee: platformFeeDollars,
      chargeAmount: (baseCents + platformFeeDollars * 100 + 1501) / 100,
    },
  }),
}));

import { POST } from "../route";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const PI = "pi_terminal_1";
const MEMBERSHIP = "mem_1";
const MEMBER = "mbr_1";

function membership(overrides: Record<string, unknown> = {}) {
  return {
    id: MEMBERSHIP,
    organizationId: "org_1",
    planId: "plan_1",
    billingFrequency: "annual",
    status: "pending",
    paidMonths: 60,
    nextPaymentDue: null,
    billingAnniversaryDay: 2, // the day the record was created
    payerMemberId: null,
    payerRelationship: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    subscriptionStatus: null,
    paymentMethod: null,
    ...overrides,
  };
}

function request(body: Record<string, unknown> = { paymentIntentId: PI, membershipId: MEMBERSHIP, memberId: MEMBER }) {
  return { json: () => Promise.resolve(body) } as unknown as Request;
}

type Res = { status: number; body: Record<string, unknown> };
const post = (req = request()) => POST(req) as unknown as Promise<Res>;

function paymentIntent(overrides: Record<string, unknown> = {}) {
  return {
    id: PI,
    status: "succeeded",
    latest_charge: "ch_terminal_1",
    metadata: {
      membership_id: MEMBERSHIP,
      include_enrollment_fee: "false",
      enrollment_fee_amount_cents: "0",
    },
    ...overrides,
  };
}

const duesRows = () => h.payments.filter((r) => r.type === "dues");

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  // "Today" is 2026-12-09 in the org's timezone (see the invoice-generator mock).
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T20:00:00Z"));
  vi.clearAllMocks();
  h.payments.length = 0;
  h.order.length = 0;
  h.resetSeq();

  h.getOrganizationId.mockResolvedValue("org_1");
  h.membershipsGetById.mockResolvedValue(membership());
  h.membershipsUpdate.mockImplementation(async (input: Record<string, unknown>) => {
    if (input.stripeSubscriptionId) h.order.push("link-membership");
    else if (input.billingAnniversaryDay) h.order.push("set-billing-day");
    return {};
  });
  h.membersGetById.mockResolvedValue({ id: MEMBER, firstName: "Torab", middleName: null, lastName: "Torabi", email: null });
  h.plansGetById.mockResolvedValue({ id: "plan_1", name: "Married", enrollmentFee: 500, pricing: { monthly: 40, biannual: 240, annual: 480 } });
  h.orgsGetById.mockResolvedValue({
    id: "org_1",
    timezone: "America/Los_Angeles",
    platformFees: null,
    platformFeeDiscounts: null,
    passFeesToMember: true,
    stripeConnectId: "acct_1",
    stripeOnboarded: true,
  });
  h.piRetrieve.mockResolvedValue(paymentIntent());
  h.getReusablePaymentMethod.mockResolvedValue({ paymentMethodId: "pm_generated", last4: "0236", brand: "visa" });
  h.getOrCreateStripeCustomer.mockResolvedValue("cus_member");
  h.retireMembershipSubscriptions.mockImplementation(async () => { h.order.push("retire"); return []; });
  h.pmAttach.mockImplementation(async () => { h.order.push("attach-card"); return {}; });
  h.customersUpdate.mockImplementation(async () => { h.order.push("set-default-card"); return {}; });
  h.createMembershipSubscription.mockImplementation(async () => {
    h.order.push("create-subscription");
    return { subscription: { id: `sub_new_${h.createMembershipSubscription.mock.calls.length}`, status: "trialing" } };
  });
  h.generateAdHocInvoiceMetadata.mockImplementation(async () => ({
    invoiceNumber: `INV-${h.generateAdHocInvoiceMetadata.mock.calls.length}`,
    dueDate: "2026-12-09",
    periodStart: "2026-12-09",
    periodEnd: "2027-12-08",
    periodLabel: "2026-2027",
  }));
  h.settlePayment.mockImplementation(async ({ paymentId }: { paymentId: string }) => {
    h.order.push("settle");
    const row = h.payments.find((r) => r.id === paymentId);
    if (!row) return { success: false, error: "Payment not found" };
    row.status = "completed";
    return { success: true, newPaidMonths: 72, newStatus: "pending", becameEligible: false };
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("POST /api/stripe/terminal/complete-enrollment", () => {
  describe("a single call", () => {
    it("creates one subscription, one dues row, and credits once", async () => {
      const res = await post();

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        subscriptionId: "sub_new_1",
        paymentMethodLast4: "0236",
        monthsCredited: 12,
        nextChargeDate: "2027-12-09",
        paidMonths: 72,
      });
      expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
      expect(h.settlePayment).toHaveBeenCalledTimes(1);

      expect(duesRows()).toHaveLength(1);
      expect(duesRows()[0]).toMatchObject({
        status: "completed",
        months_credited: 12,
        amount: 480,
        stripe_payment_intent_id: PI,
        stripe_charge_id: "ch_terminal_1",
        stripe_payment_method_type: "card_present",
      });
    });

    it("retires the old subscription before the new card becomes the default, and settles last", async () => {
      await post();

      // Default-card change triggers past-due recovery in the webhook. If the old
      // subscription were still alive then, its open invoice would be paid on top
      // of the charge just taken at the reader.
      expect(h.order).toEqual([
        "retire",
        "attach-card",
        "set-default-card",
        "create-subscription",
        "link-membership",
        "settle",
      ]);
    });

    it("claims the charge as 'processing' so the payment_intent webhook cannot settle it early", async () => {
      let statusDuringStripeWork: unknown;
      h.createMembershipSubscription.mockImplementationOnce(async () => {
        statusDuringStripeWork = duesRows()[0]?.status;
        return { subscription: { id: "sub_new_1", status: "trialing" } };
      });

      await post();

      expect(statusDuringStripeWork).toBe("processing");
    });

    it("looks for an existing subscription on the row, the row's customer (a payer's) and the member's own", async () => {
      h.membershipsGetById.mockResolvedValue(
        membership({ stripeSubscriptionId: "sub_old", stripeCustomerId: "cus_payer", payerMemberId: "mbr_payer" })
      );

      await post();

      expect(h.retireMembershipSubscriptions).toHaveBeenCalledWith({
        membershipId: MEMBERSHIP,
        linkedSubscriptionId: "sub_old",
        customerIds: ["cus_payer", "cus_member"],
        reason: `Replaced by in-person Terminal payment ${PI}`,
      });
      expect(h.membershipsUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: MEMBERSHIP, stripeSubscriptionId: "sub_new_1", stripeCustomerId: "cus_member", autoPayEnabled: true })
      );
    });

    it("records the enrollment fee once when the charge included it", async () => {
      h.membershipsGetById.mockResolvedValue(membership({ enrollmentFeeStatus: "unpaid" }));
      h.piRetrieve.mockResolvedValue(
        paymentIntent({ metadata: { membership_id: MEMBERSHIP, include_enrollment_fee: "true", enrollment_fee_amount_cents: "50000" } })
      );

      await post();

      const feeRows = h.payments.filter((r) => r.type === "enrollment_fee");
      expect(feeRows).toHaveLength(1);
      expect(feeRows[0]).toMatchObject({ amount: 500, status: "completed", months_credited: 0, stripe_payment_intent_id: PI });
      expect(h.membershipsUpdate).toHaveBeenCalledWith(expect.objectContaining({ enrollmentFeeStatus: "paid" }));
      expect(duesRows()).toHaveLength(1);
    });
  });

  describe("when the new subscription takes its first automatic charge", () => {
    const firstCharge = () => {
      const args = h.createMembershipSubscription.mock.calls[0][0] as { trialEnd: number };
      return new Date(args.trialEnd * 1000).toISOString();
    };
    const billingDayUpdates = () =>
      h.membershipsUpdate.mock.calls
        .map(([input]) => input as Record<string, unknown>)
        .filter((input) => input.billingAnniversaryDay !== undefined)
        .map((input) => ({ day: input.billingAnniversaryDay, withSubscriptionLink: !!input.stripeSubscriptionId }));

    it("a member already paid ahead is charged when the ledger says dues are next owed (the Nov 2026 cases)", async () => {
      // Paid through Feb 15, 2027; pays another year at the reader on Dec 9, 2026.
      // The reader used to schedule Dec 9, 2027: ten weeks before the ledger's date.
      h.membershipsGetById.mockResolvedValue(membership({ nextPaymentDue: "2027-02-15", billingAnniversaryDay: 15 }));

      const res = await post();

      expect(res.status).toBe(200);
      expect(firstCharge()).toBe("2028-02-15T00:00:00.000Z");
      expect(res.body.nextChargeDate).toBe("2028-02-15");
      // The ledger keeps its billing day; Stripe follows the ledger.
      expect(billingDayUpdates()).toEqual([]);
    });

    it("a member paid a full year ahead is charged two years out, not one", async () => {
      h.membershipsGetById.mockResolvedValue(membership({ nextPaymentDue: "2027-12-09", billingAnniversaryDay: 9 }));

      await post();

      expect(firstCharge()).toBe("2028-12-09T00:00:00.000Z");
    });

    it("a first payment is charged a full period from today, and the ledger's cycle starts today", async () => {
      // nextPaymentDue null, billing day 2 left over from when the record was made.
      await post();

      expect(firstCharge()).toBe("2027-12-09T00:00:00.000Z");
      // Saved with the subscription link, before the payment is credited, so the
      // ledger computes its first due date from the 9th and not the 2nd.
      expect(billingDayUpdates()).toEqual([{ day: 9, withSubscriptionLink: true }]);
      expect(h.order.indexOf("link-membership")).toBeLessThan(h.order.indexOf("settle"));
    });

    it("an overdue member is charged a full period from today, not on the ledger's nearer date", async () => {
      // Three months behind. The ledger only reaches Sep 15, 2027 after this
      // payment; charging then would be nine months after they paid for a year.
      h.membershipsGetById.mockResolvedValue(membership({ nextPaymentDue: "2026-09-15", billingAnniversaryDay: 15 }));

      const res = await post();

      expect(firstCharge()).toBe("2027-12-09T00:00:00.000Z");
      expect(res.body.nextChargeDate).toBe("2027-12-09");
      // The payment is credited against the old cycle first; only then does the
      // billing day move to the day Stripe will charge.
      expect(billingDayUpdates()).toEqual([{ day: 9, withSubscriptionLink: false }]);
      expect(h.order.indexOf("settle")).toBeLessThan(h.order.indexOf("set-billing-day"));
    });

    it("a monthly member far behind is charged next month, never within days", async () => {
      h.membershipsGetById.mockResolvedValue(
        membership({ billingFrequency: "monthly", nextPaymentDue: "2026-03-15", billingAnniversaryDay: 15 })
      );

      await post();

      expect(firstCharge()).toBe("2027-01-09T00:00:00.000Z");
    });

    it("fails before charging anything to the ledger when the due date on the row is not a date", async () => {
      h.membershipsGetById.mockResolvedValue(membership({ nextPaymentDue: "not-a-date" }));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await post();

      expect(res.status).toBe(500);
      expect(h.payments).toHaveLength(0);
      expect(h.createMembershipSubscription).not.toHaveBeenCalled();
      expect(h.settlePayment).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });

  describe("called more than once for the same charge", () => {
    it("three overlapping calls produce one subscription and one credit (the Nov 2026 incident)", async () => {
      const results = await Promise.all([post(), post(), post()]);

      expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
      expect(h.settlePayment).toHaveBeenCalledTimes(1);
      expect(h.retireMembershipSubscriptions).toHaveBeenCalledTimes(1);
      expect(duesRows()).toHaveLength(1);
      expect(duesRows()[0].status).toBe("completed");

      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      // The losers are told it is in hand; none of them reports a failure to charge.
      expect(statuses.filter((s) => s === 409)).toHaveLength(2);
    });

    it("a repeat call after completion reports success and touches nothing", async () => {
      await post();
      h.membershipsGetById.mockResolvedValue(
        membership({
          stripeSubscriptionId: "sub_new_1",
          subscriptionStatus: "trialing",
          paidMonths: 72,
          paymentMethod: { type: "card", last4: "0236", brand: "visa" },
        })
      );
      vi.clearAllMocks();
      h.getOrganizationId.mockResolvedValue("org_1");

      const res = await post();

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        alreadyCompleted: true,
        subscriptionId: "sub_new_1",
        paymentMethodLast4: "0236",
        paymentMethodBrand: "visa",
        monthsCredited: 12,
        paidMonths: 72,
      });
      expect(h.retireMembershipSubscriptions).not.toHaveBeenCalled();
      expect(h.createMembershipSubscription).not.toHaveBeenCalled();
      expect(h.customersUpdate).not.toHaveBeenCalled();
      expect(h.settlePayment).not.toHaveBeenCalled();
      expect(h.generateAdHocInvoiceMetadata).not.toHaveBeenCalled(); // no invoice number burned
      expect(duesRows()).toHaveLength(1);
    });

    it("refuses while another call is still working on the charge", async () => {
      h.payments.push({
        id: "pay_inflight",
        type: "dues",
        status: "processing",
        stripe_payment_intent_id: PI,
        stripe_payment_method_type: "card_present",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      const res = await post();

      expect(res.status).toBe(409);
      expect(String(res.body.error)).toContain("will not be charged again");
      expect(h.createMembershipSubscription).not.toHaveBeenCalled();
      expect(h.payments).toHaveLength(1); // the other call's claim is left alone
    });

    it("takes over a claim that went quiet (the first call died mid-flight)", async () => {
      const longAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      h.payments.push({
        id: "pay_abandoned",
        type: "dues",
        status: "processing",
        stripe_payment_intent_id: PI,
        stripe_payment_method_type: "card_present",
        months_credited: 12,
        created_at: longAgo,
        updated_at: longAgo,
      });

      const res = await post();

      expect(res.status).toBe(200);
      expect(h.settlePayment).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "pay_abandoned" }));
      expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
      expect(duesRows()).toHaveLength(1);
      expect(duesRows()[0].status).toBe("completed");
    });

    it("only one of two simultaneous retries takes over an abandoned claim", async () => {
      const longAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      h.payments.push({
        id: "pay_abandoned",
        type: "dues",
        status: "processing",
        stripe_payment_intent_id: PI,
        stripe_payment_method_type: "card_present",
        created_at: longAgo,
        updated_at: longAgo,
      });

      const results = await Promise.all([post(), post()]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(h.createMembershipSubscription).toHaveBeenCalledTimes(1);
      expect(h.settlePayment).toHaveBeenCalledTimes(1);
    });
  });

  describe("when something fails after the card was charged", () => {
    it("releases the claim so an immediate retry can finish the job", async () => {
      h.createMembershipSubscription.mockRejectedValueOnce(new Error("Stripe API is down"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const failed = await post();

      expect(failed.status).toBe(500);
      expect(failed.body.error).toBe("Stripe API is down");
      expect(h.payments).toHaveLength(0); // no orphan row, no credit
      expect(h.settlePayment).not.toHaveBeenCalled();

      const retried = await post();

      expect(retried.status).toBe(200);
      expect(duesRows()).toHaveLength(1);
      expect(h.settlePayment).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it("does not create a subscription if the old one could not be retired", async () => {
      h.retireMembershipSubscriptions.mockRejectedValueOnce(new Error("could not cancel sub_old"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await post();

      expect(res.status).toBe(500);
      expect(h.customersUpdate).not.toHaveBeenCalled();
      expect(h.createMembershipSubscription).not.toHaveBeenCalled();
      expect(h.payments).toHaveLength(0);
      errorSpy.mockRestore();
    });

    it("fails, and releases the claim, when the months could not be credited", async () => {
      h.settlePayment.mockResolvedValueOnce({ success: false, error: "Failed to update membership" });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await post();

      expect(res.status).toBe(500);
      expect(res.body.error).toBe("Failed to update membership");
      expect(h.payments).toHaveLength(0);
      errorSpy.mockRestore();
    });

    it("never deletes a row that was already settled", async () => {
      // An overdue member: the billing day is updated after the payment is
      // credited. Settle succeeds, then that cosmetic update throws: still a success.
      h.membershipsGetById.mockResolvedValue(membership({ nextPaymentDue: "2026-09-15", billingAnniversaryDay: 15 }));
      h.membershipsUpdate.mockImplementation(async (input: Record<string, unknown>) => {
        if (input.billingAnniversaryDay && !input.stripeSubscriptionId) throw new Error("db hiccup");
        return {};
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const res = await post();

      expect(res.status).toBe(200);
      expect(duesRows()).toHaveLength(1);
      expect(duesRows()[0].status).toBe("completed");
      errorSpy.mockRestore();
    });
  });

  describe("validation, before anything is written", () => {
    it("rejects a charge taken for a different membership", async () => {
      h.piRetrieve.mockResolvedValue(paymentIntent({ metadata: { membership_id: "mem_someone_else" } }));

      const res = await post();

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("This payment was taken for a different membership");
      expect(h.payments).toHaveLength(0);
      expect(h.retireMembershipSubscriptions).not.toHaveBeenCalled();
      expect(h.createMembershipSubscription).not.toHaveBeenCalled();
    });

    it("rejects a charge that has not succeeded", async () => {
      h.piRetrieve.mockResolvedValue(paymentIntent({ status: "requires_payment_method" }));

      const res = await post();

      expect(res.status).toBe(400);
      expect(h.payments).toHaveLength(0);
    });

    it("rejects a membership from another organization", async () => {
      h.membershipsGetById.mockResolvedValue(membership({ organizationId: "org_other" }));

      const res = await post();

      expect(res.status).toBe(404);
      expect(h.piRetrieve).not.toHaveBeenCalled();
    });

    it("requires all three ids", async () => {
      const res = await post(request({ paymentIntentId: PI, membershipId: MEMBERSHIP }));

      expect(res.status).toBe(400);
    });
  });
});
