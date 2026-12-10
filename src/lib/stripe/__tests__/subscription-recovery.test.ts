/**
 * Card-replacement recovery and subscription retirement.
 *
 * Both exist because of real incidents (Dec 2026):
 * - A payer replaced a dead card. Only his own subscription followed the new
 *   one; the two relatives he pays for kept charging the dead card and went
 *   past_due for six weeks.
 * - An in-person Terminal payment for a member who already had a subscription
 *   created a second one, and he was billed twice a month.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const {
  mockSubscriptionsList,
  mockSubscriptionsUpdate,
  mockSubscriptionsRetrieve,
  mockSubscriptionsCancel,
  mockInvoicesList,
  mockInvoicesPay,
  mockInvoicesVoid,
  mockCustomersRetrieve,
  mockStripeInstance,
  callOrder,
} = vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = "sk_test_fake_key_for_tests";

  const callOrder: string[] = [];
  const mockSubscriptionsList = vi.fn();
  const mockSubscriptionsUpdate = vi.fn();
  const mockSubscriptionsRetrieve = vi.fn();
  const mockSubscriptionsCancel = vi.fn();
  const mockInvoicesList = vi.fn();
  const mockInvoicesPay = vi.fn();
  const mockInvoicesVoid = vi.fn();
  const mockCustomersRetrieve = vi.fn();

  return {
    mockSubscriptionsList,
    mockSubscriptionsUpdate,
    mockSubscriptionsRetrieve,
    mockSubscriptionsCancel,
    mockInvoicesList,
    mockInvoicesPay,
    mockInvoicesVoid,
    mockCustomersRetrieve,
    callOrder,
    mockStripeInstance: {
      subscriptions: {
        list: mockSubscriptionsList,
        update: mockSubscriptionsUpdate,
        retrieve: mockSubscriptionsRetrieve,
        cancel: mockSubscriptionsCancel,
      },
      invoices: {
        list: mockInvoicesList,
        pay: mockInvoicesPay,
        voidInvoice: mockInvoicesVoid,
      },
      customers: { retrieve: mockCustomersRetrieve },
    },
  };
});

vi.mock("stripe", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("stripe");
  class MockStripe {
    constructor() {
      return mockStripeInstance;
    }
    static errors = actual.default.errors;
  }
  return { default: MockStripe };
});

import Stripe from "stripe";
import { recoverPastDueSubscriptions, retireMembershipSubscriptions } from "../index";

function sub(
  id: string,
  status: string,
  defaultPaymentMethod: string | null,
  membershipId: string | null = `mem_${id}`
) {
  return {
    id,
    status,
    default_payment_method: defaultPaymentMethod,
    metadata: membershipId ? { membership_id: membershipId } : {},
  };
}

function resourceMissing(message: string) {
  return Stripe.errors.StripeError.generate({
    type: "invalid_request_error",
    message,
    code: "resource_missing",
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  callOrder.length = 0;
  mockSubscriptionsUpdate.mockImplementation(async (id: string) => {
    callOrder.push(`update:${id}`);
    return { id };
  });
  mockSubscriptionsCancel.mockImplementation(async (id: string) => {
    callOrder.push(`cancel:${id}`);
    return { id, status: "canceled" };
  });
  mockInvoicesPay.mockImplementation(async (id: string) => {
    callOrder.push(`pay:${id}`);
    return { id, status: "paid" };
  });
  mockInvoicesVoid.mockImplementation(async (id: string) => {
    callOrder.push(`void:${id}`);
    return { id, status: "void" };
  });
  mockInvoicesList.mockResolvedValue({ data: [] });
});

describe("recoverPastDueSubscriptions", () => {
  it("moves a payer's healthy subscriptions off the replaced card", async () => {
    mockSubscriptionsList.mockResolvedValueOnce({
      data: [
        sub("sub_own", "active", "pm_new"),
        sub("sub_relative_a", "active", "pm_old"),
        sub("sub_relative_b", "trialing", "pm_old"),
      ],
    });

    const result = await recoverPastDueSubscriptions({
      customerId: "cus_payer",
      paymentMethodId: "pm_new",
      previousPaymentMethodId: "pm_old",
    });

    expect(mockSubscriptionsUpdate).toHaveBeenCalledTimes(2);
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith("sub_relative_a", { default_payment_method: "pm_new" });
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith("sub_relative_b", { default_payment_method: "pm_new" });
    expect(result.subscriptionsRepointed).toEqual(["sub_relative_a", "sub_relative_b"]);
    // Nothing was past due, so nothing is charged.
    expect(mockInvoicesPay).not.toHaveBeenCalled();
    expect(result.subscriptionsChecked).toBe(0);
  });

  it("leaves healthy subscriptions on a different card alone", async () => {
    mockSubscriptionsList.mockResolvedValueOnce({
      data: [sub("sub_other_card", "active", "pm_someone_elses"), sub("sub_customer_default", "active", null)],
    });

    const result = await recoverPastDueSubscriptions({
      customerId: "cus_payer",
      paymentMethodId: "pm_new",
      previousPaymentMethodId: "pm_old",
    });

    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
    expect(result.subscriptionsRepointed).toEqual([]);
  });

  it("does not touch healthy subscriptions when the replaced card is unknown", async () => {
    mockSubscriptionsList.mockResolvedValueOnce({ data: [sub("sub_a", "active", "pm_old")] });

    const result = await recoverPastDueSubscriptions({ customerId: "cus_1", paymentMethodId: "pm_new" });

    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
    expect(result.subscriptionsRepointed).toEqual([]);
  });

  it("ignores subscriptions that are not ours and ones that are finished", async () => {
    mockSubscriptionsList.mockResolvedValueOnce({
      data: [
        sub("sub_foreign", "active", "pm_old", null),
        sub("sub_foreign_due", "past_due", "pm_old", null),
        sub("sub_done", "canceled", "pm_old"),
        sub("sub_expired", "incomplete_expired", "pm_old"),
      ],
    });

    const result = await recoverPastDueSubscriptions({
      customerId: "cus_1",
      paymentMethodId: "pm_new",
      previousPaymentMethodId: "pm_old",
    });

    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
    expect(mockInvoicesPay).not.toHaveBeenCalled();
    expect(result.subscriptionsChecked).toBe(0);
  });

  it("points past-due subscriptions at the new card and pays open invoices oldest first", async () => {
    mockSubscriptionsList.mockResolvedValueOnce({ data: [sub("sub_due", "past_due", "pm_old")] });
    mockInvoicesList.mockResolvedValueOnce({
      data: [
        { id: "in_newer", created: 200 },
        { id: "in_older", created: 100 },
      ],
    });

    const result = await recoverPastDueSubscriptions({ customerId: "cus_1", paymentMethodId: "pm_new" });

    expect(callOrder).toEqual(["update:sub_due", "pay:in_older", "pay:in_newer"]);
    expect(mockInvoicesPay).toHaveBeenCalledWith("in_older", { payment_method: "pm_new" });
    expect(result.invoicesPaid).toEqual(["in_older", "in_newer"]);
    expect(result.subscriptionsChecked).toBe(1);
  });

  it("stops charging a subscription after the first decline, and records it", async () => {
    mockSubscriptionsList.mockResolvedValueOnce({ data: [sub("sub_due", "unpaid", "pm_new")] });
    mockInvoicesList.mockResolvedValueOnce({
      data: [
        { id: "in_1", created: 100 },
        { id: "in_2", created: 200 },
      ],
    });
    mockInvoicesPay.mockReset();
    mockInvoicesPay.mockRejectedValueOnce(new Error("Your card was declined."));

    const result = await recoverPastDueSubscriptions({ customerId: "cus_1", paymentMethodId: "pm_new" });

    expect(mockInvoicesPay).toHaveBeenCalledTimes(1);
    expect(result.invoicesFailed).toEqual([{ invoiceId: "in_1", error: "Your card was declined." }]);
    // Already on the new card: no redundant update.
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
  });

  it("keeps recovering when one subscription refuses the new card", async () => {
    mockSubscriptionsList.mockResolvedValueOnce({
      data: [sub("sub_stubborn", "active", "pm_old"), sub("sub_due", "past_due", "pm_old")],
    });
    mockSubscriptionsUpdate.mockReset();
    mockSubscriptionsUpdate.mockRejectedValueOnce(new Error("boom"));
    mockSubscriptionsUpdate.mockResolvedValueOnce({ id: "sub_due" });
    mockInvoicesList.mockResolvedValueOnce({ data: [{ id: "in_1", created: 1 }] });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await recoverPastDueSubscriptions({
      customerId: "cus_1",
      paymentMethodId: "pm_new",
      previousPaymentMethodId: "pm_old",
    });

    expect(result.subscriptionsRepointed).toEqual([]);
    expect(result.invoicesPaid).toEqual(["in_1"]);
    errorSpy.mockRestore();
  });

  it("falls back to the customer's default card, and does nothing without one", async () => {
    mockCustomersRetrieve.mockResolvedValueOnce({ id: "cus_1", invoice_settings: { default_payment_method: null } });

    const result = await recoverPastDueSubscriptions({ customerId: "cus_1" });

    expect(mockSubscriptionsList).not.toHaveBeenCalled();
    expect(result).toEqual({ subscriptionsChecked: 0, subscriptionsRepointed: [], invoicesPaid: [], invoicesFailed: [] });
  });
});

describe("retireMembershipSubscriptions", () => {
  it("untags, cancels, then voids what the old subscription left open", async () => {
    mockSubscriptionsRetrieve.mockResolvedValueOnce(sub("sub_old", "past_due", "pm_old", "mem_1"));
    mockSubscriptionsList.mockResolvedValueOnce({ data: [sub("sub_old", "past_due", "pm_old", "mem_1")] });
    mockInvoicesList.mockResolvedValueOnce({ data: [{ id: "in_open_1" }, { id: "in_open_2" }] });

    const retired = await retireMembershipSubscriptions({
      membershipId: "mem_1",
      linkedSubscriptionId: "sub_old",
      customerIds: ["cus_1"],
      reason: "Replaced by in-person Terminal payment pi_1",
    });

    expect(retired).toEqual(["sub_old"]);
    // Untag first: the webhook matches a cancellation to a membership by this key.
    expect(callOrder).toEqual(["update:sub_old", "cancel:sub_old", "void:in_open_1", "void:in_open_2"]);
    expect(mockSubscriptionsUpdate).toHaveBeenCalledWith("sub_old", {
      metadata: {
        membership_id: "",
        replaced_membership_id: "mem_1",
        replaced_reason: "Replaced by in-person Terminal payment pi_1",
      },
    });
    expect(mockInvoicesList).toHaveBeenCalledWith({ subscription: "sub_old", status: "open", limit: 100 });
  });

  it("finds subscriptions the membership row does not point at, on every customer given", async () => {
    // Row points at nothing; one live sub sits on the payer's customer, a duplicate on the member's own.
    mockSubscriptionsList
      .mockResolvedValueOnce({
        data: [sub("sub_on_payer", "incomplete", "pm_x", "mem_1"), sub("sub_payers_own", "active", "pm_x", "mem_payer")],
      })
      .mockResolvedValueOnce({
        data: [sub("sub_duplicate", "trialing", "pm_y", "mem_1"), sub("sub_already_gone", "canceled", "pm_y", "mem_1")],
      });

    const retired = await retireMembershipSubscriptions({
      membershipId: "mem_1",
      linkedSubscriptionId: null,
      customerIds: ["cus_payer", null, "cus_member", "cus_payer", undefined],
      reason: "test",
    });

    expect(retired).toEqual(["sub_on_payer", "sub_duplicate"]);
    // Deduped customers, and the payer's own subscription is never touched.
    expect(mockSubscriptionsList).toHaveBeenCalledTimes(2);
    expect(mockSubscriptionsCancel).not.toHaveBeenCalledWith("sub_payers_own");
    expect(mockSubscriptionsCancel).not.toHaveBeenCalledWith("sub_already_gone");
  });

  it("never cancels a linked subscription that is tagged for another membership", async () => {
    mockSubscriptionsRetrieve.mockResolvedValueOnce(sub("sub_someone_elses", "active", "pm_x", "mem_other"));
    mockSubscriptionsList.mockResolvedValueOnce({ data: [] });

    const retired = await retireMembershipSubscriptions({
      membershipId: "mem_1",
      linkedSubscriptionId: "sub_someone_elses",
      customerIds: ["cus_1"],
      reason: "test",
    });

    expect(retired).toEqual([]);
    expect(mockSubscriptionsCancel).not.toHaveBeenCalled();
  });

  it("retires a linked subscription that carries no tag at all", async () => {
    mockSubscriptionsRetrieve.mockResolvedValueOnce(sub("sub_untagged", "active", "pm_x", null));

    const retired = await retireMembershipSubscriptions({
      membershipId: "mem_1",
      linkedSubscriptionId: "sub_untagged",
      customerIds: [],
      reason: "test",
    });

    expect(retired).toEqual(["sub_untagged"]);
  });

  it("does nothing when there is nothing live", async () => {
    mockSubscriptionsRetrieve.mockResolvedValueOnce(sub("sub_dead", "incomplete_expired", "pm_x", "mem_1"));
    mockSubscriptionsList.mockResolvedValueOnce({ data: [] });

    const retired = await retireMembershipSubscriptions({
      membershipId: "mem_1",
      linkedSubscriptionId: "sub_dead",
      customerIds: ["cus_1"],
      reason: "test",
    });

    expect(retired).toEqual([]);
    expect(mockSubscriptionsUpdate).not.toHaveBeenCalled();
    expect(mockSubscriptionsCancel).not.toHaveBeenCalled();
  });

  it("treats a linked subscription or customer that no longer exists as nothing to retire", async () => {
    mockSubscriptionsRetrieve.mockRejectedValueOnce(resourceMissing("No such subscription: sub_gone"));
    mockSubscriptionsList.mockRejectedValueOnce(resourceMissing("No such customer: cus_gone"));

    const retired = await retireMembershipSubscriptions({
      membershipId: "mem_1",
      linkedSubscriptionId: "sub_gone",
      customerIds: ["cus_gone"],
      reason: "test",
    });

    expect(retired).toEqual([]);
  });

  it("throws when a cancellation fails, so the caller cannot create a second subscription", async () => {
    mockSubscriptionsRetrieve.mockResolvedValueOnce(sub("sub_old", "active", "pm_x", "mem_1"));
    mockSubscriptionsCancel.mockReset();
    mockSubscriptionsCancel.mockRejectedValueOnce(new Error("Stripe API is down"));

    await expect(
      retireMembershipSubscriptions({ membershipId: "mem_1", linkedSubscriptionId: "sub_old", customerIds: [], reason: "test" })
    ).rejects.toThrow("Stripe API is down");
  });

  it("still cancels when Stripe refuses the untag, and survives a failed void", async () => {
    mockSubscriptionsRetrieve.mockResolvedValueOnce(sub("sub_half_made", "incomplete", "pm_x", "mem_1"));
    mockSubscriptionsUpdate.mockReset();
    mockSubscriptionsUpdate.mockRejectedValueOnce(new Error("cannot update an incomplete subscription"));
    mockInvoicesList.mockReset();
    mockInvoicesList.mockRejectedValueOnce(new Error("list failed"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const retired = await retireMembershipSubscriptions({
      membershipId: "mem_1",
      linkedSubscriptionId: "sub_half_made",
      customerIds: [],
      reason: "test",
    });

    expect(retired).toEqual(["sub_half_made"]);
    expect(mockSubscriptionsCancel).toHaveBeenCalledWith("sub_half_made");
    errorSpy.mockRestore();
  });

  it("rethrows unexpected Stripe errors while looking for subscriptions", async () => {
    mockSubscriptionsRetrieve.mockRejectedValueOnce(new Error("rate limited"));

    await expect(
      retireMembershipSubscriptions({ membershipId: "mem_1", linkedSubscriptionId: "sub_x", customerIds: [], reason: "test" })
    ).rejects.toThrow("rate limited");
    expect(mockSubscriptionsCancel).not.toHaveBeenCalled();
  });
});
