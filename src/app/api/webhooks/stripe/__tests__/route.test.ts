import { describe, it, expect, vi, beforeEach } from "vitest";
import type Stripe from "stripe";

// ---------------------------------------------------------------------------
// Hoisted mock variables — available inside vi.mock factories
// ---------------------------------------------------------------------------
const {
  mockConstructEvent,
  mockSubscriptionsRetrieve,
  mockPaymentMethodsRetrieve,
  mockInvoicesUpdate,
  mockInvoicesList,
  mockInvoicesRetrieve,
  mockCustomersUpdate,
  mockPricesCreate,
  mockSubscriptionsCreate,
  mockPaymentIntentsCreate,
  mockPaymentIntentsRetrieve,
  mockSettlePayment,
  mockGenerateAdHocInvoiceMetadata,
  mockGetTodayInOrgTimezone,
  mockCalculateFees,
  mockReverseCalculateBaseAmount,
  mockSendPaymentReceiptEmail,
  mockSendPaymentFailedEmail,
  mockCalculateArrearsCharge,
  mockDescribePaymentMethod,
  mockRecoverPastDueSubscriptions,
  mockGetByCheckoutSessionId,
  mockGetBySetupIntentId,
  mockRecordFullPayment,
  supabaseQueues,
  supabaseInsertCalls,
  supabaseUpdateCalls,
  supabaseFilterCalls,
} = vi.hoisted(() => {
  // Set env vars inside hoisted block so they're available when route.ts module loads
  process.env.STRIPE_SECRET_KEY = "sk_test_mock";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_mock";

  return {
    mockConstructEvent: vi.fn(),
    mockSubscriptionsRetrieve: vi.fn(),
    mockPaymentMethodsRetrieve: vi.fn(),
    mockInvoicesUpdate: vi.fn(),
    mockInvoicesList: vi.fn(),
    mockInvoicesRetrieve: vi.fn(),
    mockCustomersUpdate: vi.fn(),
    mockPricesCreate: vi.fn(),
    mockSubscriptionsCreate: vi.fn(),
    mockPaymentIntentsCreate: vi.fn(),
    mockPaymentIntentsRetrieve: vi.fn(),
    mockSettlePayment: vi.fn(),
    mockGenerateAdHocInvoiceMetadata: vi.fn(),
    mockGetTodayInOrgTimezone: vi.fn(),
    mockCalculateFees: vi.fn(),
    mockReverseCalculateBaseAmount: vi.fn(),
    mockSendPaymentReceiptEmail: vi.fn(),
    mockSendPaymentFailedEmail: vi.fn(),
    mockCalculateArrearsCharge: vi.fn(),
    mockDescribePaymentMethod: vi.fn(() => ({ type: "card", last4: "4242", brand: "visa" })),
    mockRecoverPastDueSubscriptions: vi.fn(),
    mockGetByCheckoutSessionId: vi.fn(),
    mockGetBySetupIntentId: vi.fn(),
    mockRecordFullPayment: vi.fn(),
    supabaseQueues: {} as Record<string, Array<{ data?: unknown; error?: { message: string; code?: string } | null }>>,
    supabaseInsertCalls: [] as Array<{ table: string; data: unknown }>,
    supabaseUpdateCalls: [] as Array<{ table: string; data: unknown }>,
    supabaseFilterCalls: [] as Array<{ table: string; method: string; args: unknown[] }>,
  };
});

// ---------------------------------------------------------------------------
// Mock all external dependencies
// ---------------------------------------------------------------------------

vi.mock("server-only", () => ({}));

vi.mock("stripe", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("stripe");

  const mockStripeInstance = {
    webhooks: { constructEvent: mockConstructEvent },
    subscriptions: {
      retrieve: mockSubscriptionsRetrieve,
      create: mockSubscriptionsCreate,
    },
    paymentMethods: { retrieve: mockPaymentMethodsRetrieve },
    invoices: { update: mockInvoicesUpdate, list: mockInvoicesList, retrieve: mockInvoicesRetrieve },
    customers: { update: mockCustomersUpdate },
    prices: { create: mockPricesCreate },
    paymentIntents: { create: mockPaymentIntentsCreate, retrieve: mockPaymentIntentsRetrieve },
  };

  class MockStripe {
    constructor() {
      return mockStripeInstance;
    }
    static errors = actual.default.errors;
  }

  return { default: MockStripe };
});

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue({
    get: vi.fn((name: string) => {
      if (name === "stripe-signature") return "sig_test_123";
      return null;
    }),
  }),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    json: vi.fn((body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status || 200,
    })),
  },
}));

// ---------------------------------------------------------------------------
// Supabase mock with chainable API
// ---------------------------------------------------------------------------

function enqueueResult(table: string, result: { data?: unknown; error?: { message: string; code?: string } | null }) {
  if (!supabaseQueues[table]) supabaseQueues[table] = [];
  supabaseQueues[table].push(result);
}

function dequeueResult(table: string) {
  const queue = supabaseQueues[table];
  if (queue && queue.length > 0) return queue.shift()!;
  return { data: null, error: null };
}

function resetQueues() {
  for (const key of Object.keys(supabaseQueues)) {
    delete supabaseQueues[key];
  }
  supabaseInsertCalls.length = 0;
  supabaseUpdateCalls.length = 0;
  supabaseFilterCalls.length = 0;
}

function buildChain(table: string) {
  const chain: Record<string, unknown> = {};
  const chainMethods = ["select", "eq", "neq", "not", "or", "is", "in", "gte", "order", "limit"];

  for (const method of chainMethods) {
    chain[method] = vi.fn((...args: unknown[]) => {
      supabaseFilterCalls.push({ table, method, args });
      return chain;
    });
  }

  chain.insert = vi.fn((data: unknown) => {
    supabaseInsertCalls.push({ table, data });
    return buildChain(table);
  });

  chain.update = vi.fn((data: unknown) => {
    supabaseUpdateCalls.push({ table, data });
    return buildChain(table);
  });

  chain.delete = vi.fn(() => buildChain(table));

  chain.single = vi.fn(() => Promise.resolve(dequeueResult(table)));
  chain.maybeSingle = vi.fn(() => Promise.resolve(dequeueResult(table)));

  // For non-terminal chains (insert/update without select)
  chain.then = (resolve: (val: unknown) => void) => {
    return Promise.resolve(dequeueResult(table)).then(resolve);
  };

  return chain;
}

vi.mock("@/lib/supabase/server", () => ({
  createServiceRoleClient: () => ({
    from: vi.fn((table: string) => buildChain(table)),
  }),
  createClientForContext: vi.fn(),
}));

vi.mock("@/lib/billing/engine", () => ({
  settlePayment: (...args: unknown[]) => mockSettlePayment(...args),
}));

vi.mock("@/lib/billing/invoice-generator", () => ({
  generateAdHocInvoiceMetadata: (...args: unknown[]) => mockGenerateAdHocInvoiceMetadata(...args),
  getTodayInOrgTimezone: (...args: unknown[]) => mockGetTodayInOrgTimezone(...args),
}));

vi.mock("@/lib/stripe", () => ({
  calculateFees: (...args: unknown[]) => mockCalculateFees(...args),
  reverseCalculateBaseAmount: (...args: unknown[]) => mockReverseCalculateBaseAmount(...args),
  calculateArrearsCharge: (...args: unknown[]) => mockCalculateArrearsCharge(...args),
  describePaymentMethod: (...args: unknown[]) => mockDescribePaymentMethod(...args),
  recoverPastDueSubscriptions: (...args: unknown[]) => mockRecoverPastDueSubscriptions(...args),
  getPlatformFee: (fees: Record<string, number> | null | undefined, freq: string) => fees?.[freq] || 0,
}));

vi.mock("@/lib/email/send-payment-receipt", () => ({
  sendPaymentReceiptEmail: (...args: unknown[]) => mockSendPaymentReceiptEmail(...args),
}));

vi.mock("@/lib/email/send-payment-failed", () => ({
  sendPaymentFailedEmail: (...args: unknown[]) => mockSendPaymentFailedEmail(...args),
}));

vi.mock("@/lib/database/onboarding-invites", () => ({
  OnboardingInvitesService: {
    getByCheckoutSessionId: (...args: unknown[]) => mockGetByCheckoutSessionId(...args),
    getBySetupIntentId: (...args: unknown[]) => mockGetBySetupIntentId(...args),
    recordFullPayment: (...args: unknown[]) => mockRecordFullPayment(...args),
  },
}));

// ---------------------------------------------------------------------------
// Import the route under test AFTER all mocks
// ---------------------------------------------------------------------------

import { POST } from "../route";
import { NextResponse } from "next/server";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createMockRequest(body = "mock_body"): Request {
  return {
    text: () => Promise.resolve(body),
  } as unknown as Request;
}

function createStripeEvent(
  type: string,
  dataObject: Record<string, unknown> = {},
  overrides: Partial<Stripe.Event> = {},
  previousAttributes?: Record<string, unknown>
): Stripe.Event {
  return {
    id: `evt_test_${Date.now()}`,
    type,
    data: {
      object: {
        metadata: {},
        ...dataObject,
      },
      ...(previousAttributes ? { previous_attributes: previousAttributes } : {}),
    },
    ...overrides,
  } as unknown as Stripe.Event;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Stripe Webhook Route POST", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetQueues();
  });

  describe("Signature verification", () => {
    it("should return 400 for invalid signature", async () => {
      mockConstructEvent.mockImplementation(() => {
        throw new Error("Webhook signature verification failed");
      });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith(
        { error: "Invalid signature" },
        { status: 400 }
      );
    });
  });

  describe("Ignored events", () => {
    it("should acknowledge billing_portal.configuration.created", async () => {
      const event = createStripeEvent("billing_portal.configuration.created");
      mockConstructEvent.mockReturnValueOnce(event);

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ acknowledged: true });
    });

    it("should acknowledge billing_portal.configuration.updated", async () => {
      const event = createStripeEvent("billing_portal.configuration.updated");
      mockConstructEvent.mockReturnValueOnce(event);

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ acknowledged: true });
    });

    it("should acknowledge billing_portal.session.created", async () => {
      const event = createStripeEvent("billing_portal.session.created");
      mockConstructEvent.mockReturnValueOnce(event);

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ acknowledged: true });
    });

    it("should acknowledge invoice.payment_succeeded", async () => {
      const event = createStripeEvent("invoice.payment_succeeded");
      mockConstructEvent.mockReturnValueOnce(event);

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ acknowledged: true });
    });
  });

  describe("Idempotency", () => {
    it("should skip already-processed events", async () => {
      const event = createStripeEvent("checkout.session.completed", {
        metadata: { membership_id: "mem_123" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      // Event already exists in DB
      enqueueResult("stripe_webhook_events", {
        data: { id: "we_123", status: "processed" },
      });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({
        received: true,
        duplicate: true,
      });
    });
  });

  describe("checkout.session.completed", () => {
    it("should save subscription ID to membership", async () => {
      const event = createStripeEvent("checkout.session.completed", {
        id: "cs_test_123",
        mode: "subscription",
        subscription: "sub_test_456",
        metadata: {
          membership_id: "mem_123",
          organization_id: "org_123",
        },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });

      // Subscription retrieve for payment method
      mockSubscriptionsRetrieve.mockResolvedValueOnce({
        default_payment_method: "pm_test_789",
      });
      mockPaymentMethodsRetrieve.mockResolvedValueOnce({
        type: "card",
        card: { last4: "4242", brand: "visa", exp_month: 12, exp_year: 2025 },
      });

      // Membership update
      enqueueResult("memberships", { data: null, error: null });
      // Onboarding invite lookup
      mockGetByCheckoutSessionId.mockResolvedValueOnce(null);
      // Record webhook event
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      expect(mockSubscriptionsRetrieve).toHaveBeenCalledWith("sub_test_456");
    });

    it("should handle enrollment fee in checkout", async () => {
      const event = createStripeEvent("checkout.session.completed", {
        id: "cs_test_enroll",
        mode: "subscription",
        subscription: "sub_enroll",
        metadata: {
          membership_id: "mem_enroll",
          organization_id: "org_123",
          member_id: "mbr_123",
          includes_enrollment_fee: "true",
          enrollment_fee_amount_cents: "5000",
        },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      // Enrollment fee payment insert
      enqueueResult("payments", { data: null, error: null });
      // Subscription retrieve
      mockSubscriptionsRetrieve.mockResolvedValueOnce({
        default_payment_method: "pm_123",
      });
      mockPaymentMethodsRetrieve.mockResolvedValueOnce({
        type: "card",
        card: { last4: "1234", brand: "mastercard", exp_month: 6, exp_year: 2026 },
      });
      // Membership update
      enqueueResult("memberships", { data: null, error: null });
      // Onboarding invite
      mockGetByCheckoutSessionId.mockResolvedValueOnce(null);
      // Webhook event record
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      const enrollmentInsert = supabaseInsertCalls.find(
        (c) => c.table === "payments" && (c.data as Record<string, unknown>).type === "enrollment_fee"
      );
      expect(enrollmentInsert).toBeDefined();
    });

    it("should skip when no membership_id in session metadata", async () => {
      const event = createStripeEvent("checkout.session.completed", {
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      expect(mockSubscriptionsRetrieve).not.toHaveBeenCalled();
    });

    it("should complete onboarding invite when present", async () => {
      const event = createStripeEvent("checkout.session.completed", {
        id: "cs_invite_test",
        mode: "subscription",
        subscription: "sub_invite",
        metadata: { membership_id: "mem_invite" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      mockSubscriptionsRetrieve.mockResolvedValueOnce({
        default_payment_method: null,
      });
      enqueueResult("memberships", { data: null, error: null });
      mockGetByCheckoutSessionId.mockResolvedValueOnce({
        id: "invite_123",
        status: "pending",
      });
      mockRecordFullPayment.mockResolvedValueOnce({});
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockRecordFullPayment).toHaveBeenCalledWith(
        "invite_123",
        expect.anything()
      );
    });

    it("should handle US bank account payment method", async () => {
      const event = createStripeEvent("checkout.session.completed", {
        id: "cs_bank",
        mode: "subscription",
        subscription: "sub_bank",
        metadata: { membership_id: "mem_bank" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      mockSubscriptionsRetrieve.mockResolvedValueOnce({
        default_payment_method: "pm_bank",
      });
      mockPaymentMethodsRetrieve.mockResolvedValueOnce({
        type: "us_bank_account",
        us_bank_account: { last4: "6789", bank_name: "Chase" },
        card: null,
      });
      enqueueResult("memberships", { data: null, error: null });
      mockGetByCheckoutSessionId.mockResolvedValueOnce(null);
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });
  });

  describe("customer.subscription.updated", () => {
    it("should sync subscription status to local database", async () => {
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_updated",
        status: "active",
        metadata: { membership_id: "mem_sub_update" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect(membershipUpdate).toBeDefined();
      expect((membershipUpdate!.data as Record<string, unknown>).subscription_status).toBe("active");
      expect((membershipUpdate!.data as Record<string, unknown>).auto_pay_enabled).toBe(true);
    });

    it("should map past_due status and keep auto_pay on (Stripe still retrying)", async () => {
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_past_due",
        status: "past_due",
        metadata: { membership_id: "mem_past_due" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect((membershipUpdate!.data as Record<string, unknown>).subscription_status).toBe("past_due");
      // past_due = Stripe is still retrying, so auto-pay stays on (see route.ts).
      expect((membershipUpdate!.data as Record<string, unknown>).auto_pay_enabled).toBe(true);
    });

    it("should enable auto_pay for trialing status", async () => {
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_trialing",
        status: "trialing",
        metadata: { membership_id: "mem_trialing" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect((membershipUpdate!.data as Record<string, unknown>).auto_pay_enabled).toBe(true);
    });

    it("should skip when no membership_id in metadata", async () => {
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_no_meta",
        status: "active",
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect(membershipUpdate).toBeUndefined();
    });

    it("should map canceled status correctly", async () => {
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_canceled",
        status: "canceled",
        metadata: { membership_id: "mem_canceled" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect((membershipUpdate!.data as Record<string, unknown>).subscription_status).toBe("canceled");
      expect((membershipUpdate!.data as Record<string, unknown>).auto_pay_enabled).toBe(false);
    });
  });

  describe("stale subscription events (a membership that has moved on)", () => {
    const guardFor = (subId: string) => `stripe_subscription_id.is.null,stripe_subscription_id.eq.${subId}`;
    const membershipGuards = () =>
      supabaseFilterCalls.filter((c) => c.table === "memberships" && c.method === "or").map((c) => c.args[0]);

    it("a deleted subscription only unlinks a membership that still points at it", async () => {
      const event = createStripeEvent("customer.subscription.deleted", {
        id: "sub_duplicate",
        metadata: { membership_id: "mem_has_live_sub" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      // Guard matched no row: the membership is linked to a different subscription.
      enqueueResult("memberships", { data: [], error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(membershipGuards()).toEqual([guardFor("sub_duplicate")]);
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });

    it("an expired first attempt cannot overwrite the subscription that replaced it", async () => {
      // Assign-payer charge declines -> incomplete sub. Member pays in person ->
      // new sub. 23h later the incomplete one expires, carrying the same membership_id.
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_abandoned",
        status: "incomplete_expired",
        metadata: { membership_id: "mem_paid_in_person" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: [], error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(membershipGuards()).toEqual([guardFor("sub_abandoned")]);
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });

    it("a canceled status is guarded the same way", async () => {
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_old",
        status: "canceled",
        metadata: { membership_id: "mem_x" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: [{ id: "mem_x" }], error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(membershipGuards()).toEqual([guardFor("sub_old")]);
    });

    it.each(["active", "trialing", "past_due", "unpaid", "incomplete", "paused"])(
      "a %s subscription still links itself to the membership, unguarded",
      async (status) => {
        const event = createStripeEvent("customer.subscription.updated", {
          id: "sub_live",
          status,
          metadata: { membership_id: "mem_live" },
        });
        mockConstructEvent.mockReturnValueOnce(event);

        enqueueResult("stripe_webhook_events", { data: null });
        enqueueResult("memberships", { data: [{ id: "mem_live" }], error: null });
        enqueueResult("stripe_webhook_events", { data: null, error: null });

        await POST(createMockRequest());

        expect(membershipGuards()).toEqual([]);
        const update = supabaseUpdateCalls.find((c) => c.table === "memberships");
        expect((update!.data as Record<string, unknown>).stripe_subscription_id).toBe("sub_live");
      }
    );
  });

  describe("customer.subscription.created", () => {
    it("should be handled same as subscription.updated", async () => {
      const event = createStripeEvent("customer.subscription.created", {
        id: "sub_created",
        status: "active",
        metadata: { membership_id: "mem_created" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      const update = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect(update).toBeDefined();
      expect((update!.data as Record<string, unknown>).subscription_status).toBe("active");
    });
  });

  describe("customer.subscription.deleted", () => {
    it("should clear subscription ID and mark as canceled", async () => {
      const event = createStripeEvent("customer.subscription.deleted", {
        id: "sub_deleted",
        metadata: { membership_id: "mem_deleted" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect(membershipUpdate).toBeDefined();
      expect((membershipUpdate!.data as Record<string, unknown>).stripe_subscription_id).toBeNull();
      expect((membershipUpdate!.data as Record<string, unknown>).subscription_status).toBe("canceled");
      expect((membershipUpdate!.data as Record<string, unknown>).auto_pay_enabled).toBe(false);
    });

    it("should record failed event and return 500 on DB error", async () => {
      const event = createStripeEvent("customer.subscription.deleted", {
        id: "sub_fail",
        metadata: { membership_id: "mem_fail" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: null,
        error: { message: "DB error" },
      });
      // Error recording
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.any(String) }),
        { status: 500 }
      );
    });
  });

  describe("invoice.created", () => {
    it("should set application_fee_amount for Connect subscription invoice", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_created",
        subscription: "sub_connect",
        amount_due: 5000,
        application_fee_amount: null,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_connect", organization_id: "org_connect", billing_frequency: "monthly" },
      });
      enqueueResult("organizations", {
        data: {
          stripe_connect_id: "acct_connect",
          stripe_onboarded: true,
          platform_fees: { monthly: 3, biannual: 3, annual: 3 },
          pass_fees_to_member: false,
        },
      });

      mockReverseCalculateBaseAmount.mockReturnValueOnce(4700);
      mockCalculateFees.mockReturnValueOnce({
        applicationFeeCents: 475,
        platformFeeCents: 300,
        stripeFeeCents: 175,
        netAmountCents: 4525,
      });
      mockInvoicesUpdate.mockResolvedValueOnce({});

      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockInvoicesUpdate).toHaveBeenCalledWith("inv_created", {
        application_fee_amount: 475,
      });
    });

    it("prices the fee split with the child-sponsorship discount from the membership row", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_child",
        subscription: "sub_child",
        amount_due: 2100,
        application_fee_amount: null,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: {
          id: "mem_child",
          organization_id: "org_connect",
          billing_frequency: "monthly",
          payer_member_id: "mem_dad",
          payer_relationship: "child",
        },
      });
      enqueueResult("organizations", {
        data: {
          stripe_connect_id: "acct_connect",
          stripe_onboarded: true,
          platform_fees: { monthly: 2, biannual: 9, annual: 12 },
          pass_fees_to_member: false,
          platform_fee_discounts: { child: 50 },
        },
      });

      mockReverseCalculateBaseAmount.mockReturnValueOnce(2000);
      mockCalculateFees.mockReturnValueOnce({
        applicationFeeCents: 191,
        platformFeeCents: 100,
        stripeFeeCents: 91,
        netAmountCents: 1909,
      });
      mockInvoicesUpdate.mockResolvedValueOnce({});
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      // $2 monthly fee halved to $1 for a child sponsorship
      expect(mockReverseCalculateBaseAmount).toHaveBeenCalledWith(2100, 1, false);
      expect(mockCalculateFees).toHaveBeenCalledWith(2000, 1, false);
      expect(mockInvoicesUpdate).toHaveBeenCalledWith("inv_child", { application_fee_amount: 191 });
    });

    it("charges the full fee when a payer is set but no relationship is recorded", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_norel",
        subscription: "sub_norel",
        amount_due: 2200,
        application_fee_amount: null,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: {
          id: "mem_norel",
          organization_id: "org_connect",
          billing_frequency: "monthly",
          payer_member_id: "mem_dad",
          payer_relationship: null,
        },
      });
      enqueueResult("organizations", {
        data: {
          stripe_connect_id: "acct_connect",
          stripe_onboarded: true,
          platform_fees: { monthly: 2, biannual: 9, annual: 12 },
          pass_fees_to_member: false,
          platform_fee_discounts: { child: 50 },
        },
      });

      mockReverseCalculateBaseAmount.mockReturnValueOnce(2000);
      mockCalculateFees.mockReturnValueOnce({ applicationFeeCents: 294, platformFeeCents: 200, stripeFeeCents: 94, netAmountCents: 1906 });
      mockInvoicesUpdate.mockResolvedValueOnce({});
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockReverseCalculateBaseAmount).toHaveBeenCalledWith(2200, 2, false);
    });

    it("re-reads payer fields by id when the membership came from subscription metadata", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_meta",
        subscription: "sub_meta",
        amount_due: 2100,
        application_fee_amount: null,
        metadata: {},
        subscription_details: {
          metadata: { membership_id: "mem_meta", organization_id: "org_connect", billing_frequency: "monthly" },
        },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      // Lookup by stripe_subscription_id misses (race: id not written yet)
      enqueueResult("memberships", { data: null });
      // Re-read by id for payer fields
      enqueueResult("memberships", { data: { payer_member_id: "mem_dad", payer_relationship: "child" } });
      enqueueResult("organizations", {
        data: {
          stripe_connect_id: "acct_connect",
          stripe_onboarded: true,
          platform_fees: { monthly: 2, biannual: 9, annual: 12 },
          pass_fees_to_member: false,
          platform_fee_discounts: { child: 50 },
        },
      });

      mockReverseCalculateBaseAmount.mockReturnValueOnce(2000);
      mockCalculateFees.mockReturnValueOnce({ applicationFeeCents: 191, platformFeeCents: 100, stripeFeeCents: 91, netAmountCents: 1909 });
      mockInvoicesUpdate.mockResolvedValueOnce({});
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockReverseCalculateBaseAmount).toHaveBeenCalledWith(2100, 1, false);
    });

    it("should skip non-subscription invoices", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_no_sub",
        subscription: null,
        amount_due: 5000,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockInvoicesUpdate).not.toHaveBeenCalled();
    });

    it("should skip when application_fee_amount already set", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_already_set",
        subscription: "sub_already",
        amount_due: 5000,
        application_fee_amount: 300,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockInvoicesUpdate).not.toHaveBeenCalled();
    });

    it("should skip $0 invoices", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_zero",
        subscription: "sub_zero",
        amount_due: 0,
        application_fee_amount: null,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_zero", organization_id: "org_zero", billing_frequency: "monthly" },
      });
      enqueueResult("organizations", {
        data: {
          stripe_connect_id: "acct_zero",
          stripe_onboarded: true,
          platform_fees: { monthly: 3, biannual: 3, annual: 3 },
          pass_fees_to_member: false,
        },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockInvoicesUpdate).not.toHaveBeenCalled();
    });

    it("should skip when org has no Connect account", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_no_connect",
        subscription: "sub_no_connect",
        amount_due: 5000,
        application_fee_amount: null,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_nc", organization_id: "org_nc", billing_frequency: "monthly" },
      });
      enqueueResult("organizations", {
        data: {
          stripe_connect_id: null,
          stripe_onboarded: false,
          platform_fees: { monthly: 0, biannual: 0, annual: 0 },
          pass_fees_to_member: false,
        },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockInvoicesUpdate).not.toHaveBeenCalled();
    });

    it("should skip when no membership found for subscription", async () => {
      const event = createStripeEvent("invoice.created", {
        id: "inv_no_mem",
        subscription: "sub_orphan",
        amount_due: 5000,
        application_fee_amount: null,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockInvoicesUpdate).not.toHaveBeenCalled();
    });
  });

  describe("invoice.paid", () => {
    it("should create payment record and settle via engine", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_paid",
        subscription: "sub_paid",
        amount_paid: 5000,
        payment_intent: "pi_inv_paid",
        number: "INV-2025-001",
        metadata: {},
        subscription_details: { metadata: {} },
        billing_reason: "subscription_cycle",
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      // Lookup membership by subscription
      enqueueResult("memberships", {
        data: {
          id: "mem_inv_paid",
          organization_id: "org_inv_paid",
          member_id: "mbr_inv_paid",
          billing_frequency: "monthly",
          plan: { pricing: { monthly: 47, biannual: 270, annual: 500 } },
        },
      });
      // Check for existing completed payment (idempotency)
      enqueueResult("payments", { data: null });
      // Check for pending/processing payment to settle (PI-based)
      enqueueResult("payments", { data: null });
      // Fallback: check for orphaned processing payment (no PI)
      enqueueResult("payments", { data: null });
      // Get membership details for months
      enqueueResult("memberships", {
        data: {
          billing_frequency: "monthly",
          plan: { pricing: { monthly: 47, biannual: 270, annual: 500 } },
        },
      });
      // Org lookup
      enqueueResult("organizations", {
        data: {
          timezone: "America/New_York",
          platform_fees: { monthly: 3, biannual: 3, annual: 3 },
          stripe_connect_id: "acct_paid",
          pass_fees_to_member: false,
        },
      });

      mockGetTodayInOrgTimezone.mockReturnValueOnce("2025-02-10");
      mockReverseCalculateBaseAmount.mockReturnValueOnce(4700);
      mockCalculateFees.mockReturnValueOnce({
        chargeAmountCents: 5000,
        applicationFeeCents: 475,
        platformFeeCents: 300,
        stripeFeeCents: 175,
        netAmountCents: 4525,
        breakdown: {
          stripeFee: 1.75,
          platformFee: 3.0,
          chargeAmount: 50.0,
          totalFees: 4.75,
        },
      });

      mockGenerateAdHocInvoiceMetadata.mockResolvedValueOnce({
        invoiceNumber: "INV-ORG-001",
        dueDate: "2025-02-10",
        periodStart: "2025-02-10",
        periodEnd: "2025-03-09",
        periodLabel: "Feb 2025",
      });

      // Mock paymentIntents.retrieve for stripe_payment_method_type + charge id derivation
      mockPaymentIntentsRetrieve.mockResolvedValueOnce({
        id: "pi_inv_paid",
        payment_method: "pm_card_123",
        latest_charge: "ch_inv_paid",
      });
      mockPaymentMethodsRetrieve.mockResolvedValueOnce({
        id: "pm_card_123",
        type: "card",
        card: { last4: "4242", brand: "visa" },
      });
      // Create payment
      enqueueResult("payments", { data: { id: "pay_inv_paid" }, error: null });
      // Settle payment
      mockSettlePayment.mockResolvedValueOnce({
        success: true,
        newPaidMonths: 5,
        newStatus: "current",
        becameEligible: false,
      });
      // Record webhook event
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      expect(mockSettlePayment).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: "pay_inv_paid",
          method: "stripe",
        })
      );

      // Verify stripe_payment_method_type was included in the payment insert
      const paymentInsert = supabaseInsertCalls.find(
        (c) => c.table === "payments" && (c.data as Record<string, unknown>).type === "dues"
      );
      expect(paymentInsert).toBeDefined();
      expect((paymentInsert!.data as Record<string, unknown>).stripe_payment_method_type).toBe("card");
      // Stripe identifiers must be persisted so the payment is refundable/reconcilable
      expect((paymentInsert!.data as Record<string, unknown>).stripe_payment_intent_id).toBe("pi_inv_paid");
      expect((paymentInsert!.data as Record<string, unknown>).stripe_charge_id).toBe("ch_inv_paid");
      expect((paymentInsert!.data as Record<string, unknown>).stripe_invoice_id).toBe("inv_paid");
    });

    it("should skip $0 invoices", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_zero_paid",
        subscription: "sub_zero_paid",
        amount_paid: 0,
        metadata: {},
        subscription_details: { metadata: {} },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_z", organization_id: "org_z", member_id: "mbr_z" },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockSettlePayment).not.toHaveBeenCalled();
    });

    it("should skip duplicate payment (already completed)", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_dup",
        subscription: "sub_dup",
        amount_paid: 5000,
        payment_intent: "pi_dup",
        metadata: {},
        subscription_details: { metadata: {} },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_dup", organization_id: "org_dup", member_id: "mbr_dup" },
      });
      // Existing completed payment found
      enqueueResult("payments", { data: { id: "pay_dup_existing" } });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockSettlePayment).not.toHaveBeenCalled();
    });

    it("should subtract enrollment fee from first invoice", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_with_enroll",
        subscription: "sub_enroll",
        amount_paid: 10000,
        payment_intent: "pi_enroll",
        metadata: {},
        subscription_details: {
          metadata: {
            includes_enrollment_fee: "true",
            enrollment_fee_amount_cents: "5000",
          },
        },
        billing_reason: "subscription_create",
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_e", organization_id: "org_e", member_id: "mbr_e" },
      });
      // Check for existing completed payment
      enqueueResult("payments", { data: null });
      // Check for pending/processing payment (PI-based)
      enqueueResult("payments", { data: null });
      // Fallback: check for orphaned processing payment (no PI)
      enqueueResult("payments", { data: null });
      enqueueResult("memberships", {
        data: {
          billing_frequency: "monthly",
          plan: { pricing: { monthly: 47, biannual: 270, annual: 500 } },
        },
      });
      enqueueResult("organizations", {
        data: {
          timezone: "UTC",
          platform_fees: { monthly: 0, biannual: 0, annual: 0 },
          stripe_connect_id: null,
          pass_fees_to_member: false,
        },
      });

      mockGetTodayInOrgTimezone.mockReturnValueOnce("2025-02-10");
      mockReverseCalculateBaseAmount.mockReturnValueOnce(5000);
      mockCalculateFees.mockReturnValueOnce({
        chargeAmountCents: 5000,
        netAmountCents: 5000,
        breakdown: { stripeFee: 0, platformFee: 0, chargeAmount: 50, totalFees: 0 },
      });
      mockGenerateAdHocInvoiceMetadata.mockResolvedValueOnce({
        invoiceNumber: "INV-001",
        dueDate: "2025-02-10",
        periodStart: "2025-02-10",
        periodEnd: "2025-03-09",
        periodLabel: "Feb 2025",
      });
      // Mock paymentIntents.retrieve for stripe_payment_method_type
      mockPaymentIntentsRetrieve.mockResolvedValueOnce({
        id: "pi_enroll",
        payment_method: "pm_card_enroll",
      });
      mockPaymentMethodsRetrieve.mockResolvedValueOnce({
        id: "pm_card_enroll",
        type: "card",
        card: { last4: "4242", brand: "visa" },
      });
      enqueueResult("payments", { data: { id: "pay_enroll" }, error: null });
      mockSettlePayment.mockResolvedValueOnce({ success: true, newPaidMonths: 1, newStatus: "current" });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      // The dues amount should be $50 (10000 - 5000 = 5000 cents)
      expect(mockReverseCalculateBaseAmount).toHaveBeenCalledWith(5000, 0, false);
    });

    it("should skip when no membership or org found", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_no_mem",
        amount_paid: 5000,
        metadata: {},
        subscription_details: { metadata: {} },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockSettlePayment).not.toHaveBeenCalled();
    });
  });

  describe("invoice.payment_failed", () => {
    it("should mark membership as past_due and create failed payment", async () => {
      const event = createStripeEvent("invoice.payment_failed", {
        id: "inv_failed",
        subscription: "sub_failed",
        amount_due: 5000,
        metadata: { membership_id: "mem_failed", organization_id: "org_failed" },
        last_finalization_error: { message: "Card declined" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("payments", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });

      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect(membershipUpdate).toBeDefined();
      expect((membershipUpdate!.data as Record<string, unknown>).subscription_status).toBe("past_due");
    });

    it("should look up membership from subscription when not in metadata", async () => {
      const event = createStripeEvent("invoice.payment_failed", {
        id: "inv_failed_sub",
        subscription: "sub_failed_lookup",
        amount_due: 5000,
        metadata: {},
        last_finalization_error: null,
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_looked_up", organization_id: "org_looked_up" },
      });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("payments", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });

    it("should skip when membership cannot be determined", async () => {
      const event = createStripeEvent("invoice.payment_failed", {
        id: "inv_no_mem",
        subscription: null,
        amount_due: 5000,
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect(membershipUpdate).toBeUndefined();
    });

    describe("payment-failed email throttle", () => {
      const future = Math.floor(Date.now() / 1000) + 86400;

      function setup(attemptCount: number, nextAttempt: number | null) {
        const event = createStripeEvent("invoice.payment_failed", {
          id: "inv_throttle",
          subscription: "sub_throttle",
          amount_due: 5000,
          attempt_count: attemptCount,
          next_payment_attempt: nextAttempt,
          metadata: { membership_id: "mem_t", organization_id: "org_t", member_id: "member_t" },
          last_finalization_error: { message: "Card declined" },
        });
        mockConstructEvent.mockReturnValueOnce(event);
        enqueueResult("stripe_webhook_events", { data: null });
        enqueueResult("memberships", { data: null, error: null });
        enqueueResult("payments", { data: null, error: null });
        enqueueResult("members", {
          data: { first_name: "A", middle_name: null, last_name: "B", email: "a@b.com", preferred_language: "en" },
        });
        enqueueResult("stripe_webhook_events", { data: null, error: null });
      }

      it("skips the email on a mid-sequence retry but still records the failure", async () => {
        setup(2, future);
        await POST(createMockRequest());

        expect(mockSendPaymentFailedEmail).not.toHaveBeenCalled();
        const membershipUpdate = supabaseUpdateCalls.find((c) => c.table === "memberships");
        expect((membershipUpdate!.data as Record<string, unknown>).subscription_status).toBe("past_due");
        expect(supabaseInsertCalls.some((c) => c.table === "payments" && (c.data as Record<string, unknown>).status === "failed")).toBe(true);
      });

      it("sends the email on the first attempt", async () => {
        setup(1, future);
        await POST(createMockRequest());
        expect(mockSendPaymentFailedEmail).toHaveBeenCalledTimes(1);
        expect(mockSendPaymentFailedEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "a@b.com" }));
      });

      it("sends the email on the final attempt (no next attempt)", async () => {
        setup(4, null);
        await POST(createMockRequest());
        expect(mockSendPaymentFailedEmail).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("payment method replacement recovery", () => {
    it("customer.updated with new default PM triggers recovery", async () => {
      const event = createStripeEvent(
        "customer.updated",
        { id: "cus_1", invoice_settings: { default_payment_method: "pm_new" } },
        {},
        { invoice_settings: { default_payment_method: "pm_old" } }
      );
      mockConstructEvent.mockReturnValueOnce(event);
      mockRecoverPastDueSubscriptions.mockResolvedValue({ subscriptionsChecked: 0, invoicesPaid: [], invoicesFailed: [] });
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockRecoverPastDueSubscriptions).toHaveBeenCalledWith({
        customerId: "cus_1",
        paymentMethodId: "pm_new",
        previousPaymentMethodId: "pm_old",
      });
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });

    it("a card changed in Stripe's portal updates the card shown on every membership billed to that customer", async () => {
      const event = createStripeEvent(
        "customer.updated",
        { id: "cus_portal", invoice_settings: { default_payment_method: "pm_link" } },
        {},
        { invoice_settings: { default_payment_method: "pm_old_visa" } }
      );
      mockConstructEvent.mockReturnValueOnce(event);
      mockPaymentMethodsRetrieve.mockResolvedValueOnce({ id: "pm_link", type: "link" });
      mockDescribePaymentMethod.mockReturnValueOnce({ type: "card", brand: "link", last4: "", email: "m@example.com" });
      mockRecoverPastDueSubscriptions.mockResolvedValue({ subscriptionsChecked: 0, invoicesPaid: [], invoicesFailed: [] });
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockPaymentMethodsRetrieve).toHaveBeenCalledWith("pm_link");
      const update = supabaseUpdateCalls.find((c) => c.table === "memberships");
      expect((update!.data as Record<string, unknown>).payment_method).toEqual({
        type: "card", brand: "link", last4: "", email: "m@example.com",
      });
      const filters = supabaseFilterCalls.filter((c) => c.table === "memberships" && c.method === "eq").map((c) => c.args);
      expect(filters).toEqual([["stripe_customer_id", "cus_portal"]]);
    });

    it("a card pinned to one subscription only changes that subscription's membership", async () => {
      const event = createStripeEvent(
        "customer.subscription.updated",
        { id: "sub_one", customer: "cus_payer", status: "active", default_payment_method: "pm_new", metadata: { membership_id: "mem_one" } },
        {},
        { default_payment_method: "pm_old" }
      );
      mockConstructEvent.mockReturnValueOnce(event);
      mockPaymentMethodsRetrieve.mockResolvedValueOnce({ id: "pm_new", type: "card" });
      mockDescribePaymentMethod.mockReturnValueOnce({ type: "card", brand: "visa", last4: "4242" });
      mockRecoverPastDueSubscriptions.mockResolvedValue({ subscriptionsChecked: 0, invoicesPaid: [], invoicesFailed: [] });
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: [{ id: "mem_one" }], error: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const filters = supabaseFilterCalls.filter((c) => c.table === "memberships" && c.method === "eq").map((c) => c.args);
      expect(filters).toContainEqual(["stripe_customer_id", "cus_payer"]);
      expect(filters).toContainEqual(["stripe_subscription_id", "sub_one"]);
      const shown = supabaseUpdateCalls.filter((c) => c.table === "memberships").map((c) => (c.data as Record<string, unknown>).payment_method).filter(Boolean);
      expect(shown).toEqual([{ type: "card", brand: "visa", last4: "4242" }]);
    });

    it("a failed card lookup does not stop past-due recovery", async () => {
      const event = createStripeEvent(
        "customer.updated",
        { id: "cus_1", invoice_settings: { default_payment_method: "pm_new" } },
        {},
        { invoice_settings: { default_payment_method: "pm_old" } }
      );
      mockConstructEvent.mockReturnValueOnce(event);
      mockPaymentMethodsRetrieve.mockRejectedValueOnce(new Error("Stripe is down"));
      mockRecoverPastDueSubscriptions.mockResolvedValue({ subscriptionsChecked: 0, invoicesPaid: [], invoicesFailed: [] });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockRecoverPastDueSubscriptions).toHaveBeenCalled();
      expect(supabaseUpdateCalls.some((c) => c.table === "memberships")).toBe(false);
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      errorSpy.mockRestore();
    });

    it("customer.updated from no card to a first card has no replaced card to pass", async () => {
      const event = createStripeEvent(
        "customer.updated",
        { id: "cus_1", invoice_settings: { default_payment_method: { id: "pm_first" } } },
        {},
        { invoice_settings: { default_payment_method: null } }
      );
      mockConstructEvent.mockReturnValueOnce(event);
      mockRecoverPastDueSubscriptions.mockResolvedValue({ subscriptionsChecked: 0, invoicesPaid: [], invoicesFailed: [] });
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockRecoverPastDueSubscriptions).toHaveBeenCalledWith({ customerId: "cus_1", paymentMethodId: "pm_first" });
    });

    it("customer.updated without invoice_settings change does not trigger recovery", async () => {
      const event = createStripeEvent(
        "customer.updated",
        { id: "cus_1", invoice_settings: { default_payment_method: "pm_new" } },
        {},
        { email: "old@example.com" }
      );
      mockConstructEvent.mockReturnValueOnce(event);
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockRecoverPastDueSubscriptions).not.toHaveBeenCalled();
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });

    it("customer.subscription.updated with new default PM updates membership and triggers recovery", async () => {
      const event = createStripeEvent(
        "customer.subscription.updated",
        {
          id: "sub_pm",
          status: "past_due",
          customer: "cus_1",
          default_payment_method: "pm_new",
          metadata: { membership_id: "mem_pm" },
        },
        {},
        { default_payment_method: "pm_old" }
      );
      mockConstructEvent.mockReturnValueOnce(event);
      mockRecoverPastDueSubscriptions.mockResolvedValue({ subscriptionsChecked: 0, invoicesPaid: [], invoicesFailed: [] });
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(supabaseUpdateCalls.some((c) => c.table === "memberships")).toBe(true);
      expect(mockRecoverPastDueSubscriptions).toHaveBeenCalledWith({
        customerId: "cus_1",
        paymentMethodId: "pm_new",
        previousPaymentMethodId: "pm_old",
      });
    });

    it("customer.subscription.updated without previous_attributes does not trigger recovery", async () => {
      const event = createStripeEvent("customer.subscription.updated", {
        id: "sub_pm2",
        status: "past_due",
        customer: "cus_1",
        default_payment_method: "pm_new",
        metadata: { membership_id: "mem_pm" },
      });
      mockConstructEvent.mockReturnValueOnce(event);
      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: null, error: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(supabaseUpdateCalls.some((c) => c.table === "memberships")).toBe(true);
      expect(mockRecoverPastDueSubscriptions).not.toHaveBeenCalled();
    });
  });

  describe("payment_intent.succeeded (route version)", () => {
    it("should settle existing pending payment", async () => {
      const event = createStripeEvent("payment_intent.succeeded", {
        id: "pi_success",
        metadata: { membership_id: "mem_pi" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("payments", {
        data: { id: "pay_pi_existing", status: "pending" },
      });
      mockSettlePayment.mockResolvedValueOnce({
        success: true,
        newPaidMonths: 3,
        newStatus: "current",
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      expect(mockSettlePayment).toHaveBeenCalled();
    });

    it("should skip when payment already completed", async () => {
      const event = createStripeEvent("payment_intent.succeeded", {
        id: "pi_already_done",
        metadata: { membership_id: "mem_pi_done" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("payments", {
        data: { id: "pay_done", status: "completed" },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockSettlePayment).not.toHaveBeenCalled();
    });

    it("should skip when no membership_id in metadata", async () => {
      const event = createStripeEvent("payment_intent.succeeded", {
        id: "pi_no_meta",
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockSettlePayment).not.toHaveBeenCalled();
    });

    it("should log when no matching payment record exists", async () => {
      const event = createStripeEvent("payment_intent.succeeded", {
        id: "pi_no_payment",
        metadata: { membership_id: "mem_orphan" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("payments", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockSettlePayment).not.toHaveBeenCalled();
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });
  });

  describe("payment_intent.payment_failed (route version)", () => {
    it("should mark pending payment as failed", async () => {
      const event = createStripeEvent("payment_intent.payment_failed", {
        id: "pi_failed",
        metadata: { membership_id: "mem_pi_failed" },
        last_payment_error: { message: "Insufficient funds" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("payments", {
        data: { id: "pay_fail", status: "pending", notes: "Original note" },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      const paymentUpdate = supabaseUpdateCalls.find((c) => c.table === "payments");
      expect(paymentUpdate).toBeDefined();
      expect((paymentUpdate!.data as Record<string, unknown>).status).toBe("failed");
    });

    it("should skip when no membership_id in metadata", async () => {
      const event = createStripeEvent("payment_intent.payment_failed", {
        id: "pi_no_meta_fail",
        metadata: {},
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const paymentUpdate = supabaseUpdateCalls.find((c) => c.table === "payments");
      expect(paymentUpdate).toBeUndefined();
    });

    it("should handle non-pending payment status gracefully", async () => {
      const event = createStripeEvent("payment_intent.payment_failed", {
        id: "pi_non_pending",
        metadata: { membership_id: "mem_np" },
        last_payment_error: { message: "Card declined" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      // Payment exists but is already completed
      enqueueResult("payments", {
        data: { id: "pay_completed", status: "completed", notes: null },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      // Should not update non-pending payment
      const paymentUpdate = supabaseUpdateCalls.find((c) => c.table === "payments");
      expect(paymentUpdate).toBeUndefined();
    });
  });

  describe("Unhandled events", () => {
    it("should log and acknowledge unhandled event types", async () => {
      const event = createStripeEvent("some.unknown.event", { metadata: {} });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });
  });

  describe("Error handling", () => {
    it("should record failed webhook event on error and return 500", async () => {
      const event = createStripeEvent("customer.subscription.deleted", {
        id: "sub_error",
        metadata: { membership_id: "mem_error" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: null,
        error: { message: "Connection refused" },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: expect.any(String) }),
        { status: 500 }
      );

      const failedEventInsert = supabaseInsertCalls.find(
        (c) =>
          c.table === "stripe_webhook_events" &&
          (c.data as Record<string, unknown>).status === "failed"
      );
      expect(failedEventInsert).toBeDefined();
    });

    it("should include error message from Error objects", async () => {
      const event = createStripeEvent("customer.subscription.deleted", {
        id: "sub_error2",
        metadata: { membership_id: "mem_error2" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: null,
        error: { message: "Timeout" },
      });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const failedEventInsert = supabaseInsertCalls.find(
        (c) =>
          c.table === "stripe_webhook_events" &&
          (c.data as Record<string, unknown>).status === "failed"
      );
      expect(failedEventInsert).toBeDefined();
      expect(
        (failedEventInsert!.data as Record<string, unknown>).error_message
      ).toBeDefined();
    });
  });

  describe("Processing status and payment method type", () => {
    it("should settle a processing payment via invoice.paid", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_ach_settle",
        subscription: "sub_ach_settle",
        amount_paid: 5000,
        payment_intent: "pi_ach_settle",
        metadata: {},
        subscription_details: { metadata: {} },
        billing_reason: "subscription_cycle",
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      // Lookup membership
      enqueueResult("memberships", {
        data: { id: "mem_ach", organization_id: "org_ach", member_id: "mbr_ach" },
      });
      // No existing completed payment
      enqueueResult("payments", { data: null });
      // Found a "processing" payment to settle
      enqueueResult("payments", { data: { id: "pay_processing_1" } });
      // Settle succeeds
      mockSettlePayment.mockResolvedValueOnce({
        success: true,
        newPaidMonths: 3,
        newStatus: "current",
        becameEligible: false,
      });
      // Record webhook event
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
      expect(mockSettlePayment).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: "pay_processing_1",
          method: "stripe",
        })
      );
    });
  });

  describe("invoice.paid when the payload omits the payment intent (Basil/Clover)", () => {
    const paymentsFilters = (method: string) =>
      supabaseFilterCalls.filter((c) => c.table === "payments" && c.method === method).map((c) => c.args);

    it("settles the pre-created ACH row instead of inserting a second one", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_ach_first",
        subscription: "sub_ach_first",
        amount_paid: 4357,
        metadata: {},
        subscription_details: { metadata: {} },
        billing_reason: "subscription_create",
        // no payment_intent on the payload
      });
      mockConstructEvent.mockReturnValueOnce(event);
      mockInvoicesRetrieve.mockResolvedValueOnce({
        id: "inv_ach_first",
        payments: { data: [{ payment: { payment_intent: "pi_ach_first" } }] },
      });

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", {
        data: { id: "mem_ach_first", organization_id: "org_1", member_id: "mbr_1" },
      });
      // No completed dues row yet
      enqueueResult("payments", { data: null });
      // The row setup_intent.succeeded created while the bank debit was in transit
      enqueueResult("payments", {
        data: { id: "pay_ach_processing", notes: "First subscription payment - Invoice ABC-0001 (ACH processing)" },
      });
      mockSettlePayment.mockResolvedValueOnce({ success: true, newPaidMonths: 1, newStatus: "current" });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(mockInvoicesRetrieve).toHaveBeenCalledWith("inv_ach_first", { expand: ["payments"] });
      expect(mockSettlePayment).toHaveBeenCalledTimes(1);
      expect(mockSettlePayment).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: "pay_ach_processing",
          stripePaymentIntentId: "pi_ach_first",
          notes: "First subscription payment - Invoice ABC-0001",
        })
      );
      // No second row
      expect(supabaseInsertCalls.filter((c) => c.table === "payments")).toHaveLength(0);
      // The settled row is tied to its invoice
      expect(supabaseUpdateCalls).toContainEqual({ table: "payments", data: { stripe_invoice_id: "inv_ach_first" } });
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });

    it("matches an already-recorded invoice by invoice id or payment intent, dues rows only", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_redelivered",
        subscription: "sub_r",
        amount_paid: 4357,
        metadata: {},
        subscription_details: { metadata: {} },
      });
      mockConstructEvent.mockReturnValueOnce(event);
      mockInvoicesRetrieve.mockResolvedValueOnce({
        id: "inv_redelivered",
        payments: { data: [{ payment: { payment_intent: { id: "pi_r" } } }] },
      });

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: { id: "mem_r", organization_id: "org_1", member_id: "mbr_1" } });
      enqueueResult("payments", { data: { id: "pay_already_there" } });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(paymentsFilters("or")).toEqual([
        ["stripe_invoice_id.eq.inv_redelivered,stripe_payment_intent_id.eq.pi_r"],
      ]);
      // An enrollment fee charged on the same first invoice shares the PI. It must
      // not make the dues look paid.
      expect(paymentsFilters("eq")).toContainEqual(["type", "dues"]);
      expect(mockSettlePayment).not.toHaveBeenCalled();
      expect(supabaseInsertCalls.filter((c) => c.table === "payments")).toHaveLength(0);
    });

    it("falls back to invoice-id matching when Stripe cannot be asked for the payment intent", async () => {
      const event = createStripeEvent("invoice.paid", {
        id: "inv_no_pi",
        subscription: "sub_n",
        amount_paid: 4357,
        metadata: {},
        subscription_details: { metadata: {} },
      });
      mockConstructEvent.mockReturnValueOnce(event);
      mockInvoicesRetrieve.mockRejectedValueOnce(new Error("Stripe is down"));

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("memberships", { data: { id: "mem_n", organization_id: "org_1", member_id: "mbr_1" } });
      enqueueResult("payments", { data: { id: "pay_by_invoice" } });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      expect(paymentsFilters("or")).toEqual([["stripe_invoice_id.eq.inv_no_pi"]]);
      expect(NextResponse.json).toHaveBeenCalledWith({ received: true });
    });
  });

  describe("Webhook event recording", () => {
    it("should record successful processing", async () => {
      const event = createStripeEvent("some.new.event", {
        metadata: { organization_id: "org_rec", membership_id: "mem_rec" },
      });
      mockConstructEvent.mockReturnValueOnce(event);

      enqueueResult("stripe_webhook_events", { data: null });
      enqueueResult("stripe_webhook_events", { data: null, error: null });

      await POST(createMockRequest());

      const successInsert = supabaseInsertCalls.find(
        (c) =>
          c.table === "stripe_webhook_events" &&
          (c.data as Record<string, unknown>).status === "processed"
      );
      expect(successInsert).toBeDefined();
      expect(
        (successInsert!.data as Record<string, unknown>).organization_id
      ).toBe("org_rec");
      expect(
        (successInsert!.data as Record<string, unknown>).membership_id
      ).toBe("mem_rec");
    });
  });
});
