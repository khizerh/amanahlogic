import { headers } from "next/headers";
import { NextResponse } from "next/server";
import Stripe from "stripe";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { settlePayment } from "@/lib/billing/engine";
import {
  generateAdHocInvoiceMetadata,
  getTodayInOrgTimezone,
  parseDateInOrgTimezone,
} from "@/lib/billing/invoice-generator";
import {
  calculateFees,
  reverseCalculateBaseAmount,
  createMembershipSubscription,
  describePaymentMethod,
  recoverPastDueSubscriptions,
  enrollmentPassesFeesFromMetadata,
} from "@/lib/stripe";
import { monthsOwed, clampArrearsMonths } from "@/lib/billing/arrears";
import { resolveSetupSchedule } from "@/lib/billing/next-due-date";
import { chargeArrears } from "@/lib/billing/collect-arrears";
import { sendPaymentReceiptEmail } from "@/lib/email/send-payment-receipt";
import { sendPaymentFailedEmail } from "@/lib/email/send-payment-failed";
import { OnboardingInvitesService } from "@/lib/database/onboarding-invites";
import type { BillingFrequency, PaymentMethod, PaymentMethodDetails, PlatformFees, PlatformFeeDiscounts } from "@/lib/types";
import { resolvePlatformFee } from "@/lib/billing/platform-fee";
import { startAwaitingSponsoredAutoPay } from "@/lib/billing/sponsored-autopay";
import { claimAutoPayStart } from "@/lib/billing/autopay-claim";

export const runtime = "nodejs";

// PINNED API VERSION - DO NOT CHANGE
// See: https://docs.stripe.com/changelog#2026-02-25.clover
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const stripe = stripeSecretKey
  ? new Stripe(stripeSecretKey, {
      apiVersion: "2026-02-25.clover",
    })
  : null;

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

/**
 * Events we don't need to process
 */
const IGNORED_EVENTS = [
  "billing_portal.configuration.created",
  "billing_portal.configuration.updated",
  "billing_portal.session.created",
  "invoice.payment_succeeded", // We use invoice.paid instead
];

/**
 * Extended Invoice type covering both the legacy flat fields (pre-2025-06-30)
 * and the new `parent.subscription_details` / `payments` structure introduced
 * in API version 2025-06-30 (Basil) and carried through 2026-02-25 (Clover).
 */
type InvoiceWithSubscription = Stripe.Invoice & {
  // legacy flat fields (absent under newer API versions, retained for compat)
  subscription?: string | Stripe.Subscription | null;
  payment_intent?: string | Stripe.PaymentIntent | null;
  application_fee_amount?: number | null;
  subscription_details?: {
    metadata: Stripe.Metadata | null;
    subscription?: string | Stripe.Subscription;
    subscription_proration_date?: number;
  } | null;
  // new-shape fields
  parent?: {
    type?: string;
    subscription_details?: {
      subscription?: string | Stripe.Subscription | null;
      metadata?: Stripe.Metadata | null;
    } | null;
  } | null;
  payments?: {
    data?: Array<{
      payment?: {
        payment_intent?: string | (Stripe.PaymentIntent & { id: string }) | null;
      } | null;
    }>;
  } | null;
};

/** Extract subscription ID from legacy or new-shape invoice. */
function extractInvoiceSubscriptionId(invoice: InvoiceWithSubscription): string | null {
  const legacy = invoice.subscription;
  if (typeof legacy === "string") return legacy;
  if (legacy && typeof legacy === "object" && "id" in legacy) return legacy.id;
  const nested = invoice.parent?.subscription_details?.subscription;
  if (typeof nested === "string") return nested;
  if (nested && typeof nested === "object" && "id" in nested) return nested.id;
  return null;
}

/** Extract subscription-level metadata from legacy or new-shape invoice. */
function extractInvoiceSubscriptionMetadata(
  invoice: InvoiceWithSubscription
): Record<string, string> {
  const legacy = invoice.subscription_details?.metadata;
  if (legacy) return legacy as Record<string, string>;
  const nested = invoice.parent?.subscription_details?.metadata;
  if (nested) return nested as Record<string, string>;
  return {};
}

/** Extract first line-item metadata (which includes membership_id for our invoices). */
function extractInvoiceLineMetadata(
  invoice: InvoiceWithSubscription
): Record<string, string> {
  const lineItems = (invoice as unknown as {
    lines?: { data?: Array<{ metadata?: Record<string, string> }> };
  }).lines?.data;
  return (lineItems?.[0]?.metadata || {}) as Record<string, string>;
}

/** Extract payment_intent ID from legacy or new-shape invoice. */
function extractInvoicePaymentIntentId(invoice: InvoiceWithSubscription): string | undefined {
  const legacy = invoice.payment_intent;
  if (typeof legacy === "string") return legacy;
  if (legacy && typeof legacy === "object" && "id" in legacy) return legacy.id;
  const payments = invoice.payments?.data || [];
  for (const p of payments) {
    const pi = p.payment?.payment_intent;
    if (typeof pi === "string") return pi;
    if (pi && typeof pi === "object" && "id" in pi) return pi.id;
  }
  return undefined;
}

/**
 * POST /api/webhooks/stripe
 *
 * Handles Stripe webhook events for subscription lifecycle management.
 * Routes payments through settlePayment engine for consistent state management.
 *
 * Key events:
 * - checkout.session.completed: Save subscription ID to membership
 * - customer.subscription.updated: Sync subscription status
 * - customer.subscription.deleted: Handle cancellation
 * - invoice.created: Set application_fee_amount for Connect fee splitting
 * - invoice.paid: Create payment record and settle via engine
 * - payment_intent.succeeded/failed: Handle one-off charges
 */
export async function POST(req: Request) {
  if (!stripe) {
    console.error("[Webhook] Stripe is not configured");
    return NextResponse.json({ error: "Stripe not configured" }, { status: 500 });
  }

  const body = await req.text();
  const signature = (await headers()).get("stripe-signature");

  if (!signature || !webhookSecret) {
    console.error("[Webhook] Missing signature or webhook secret");
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    console.error("[Webhook] Signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Skip non-actionable events
  if (IGNORED_EVENTS.includes(event.type)) {
    return NextResponse.json({ acknowledged: true });
  }

  console.log(`[Webhook] Processing ${event.type} (${event.id})`);

  const supabase = createServiceRoleClient();

  // IDEMPOTENCY CHECK: only short-circuit when a prior run succeeded.
  // Rows with status='failed' must be allowed to retry on Stripe redelivery —
  // otherwise transient handler bugs become permanent silent drops.
  const { data: existingEvent } = await supabase
    .from("stripe_webhook_events")
    .select("id")
    .eq("event_id", event.id)
    .eq("status", "processed")
    .maybeSingle();

  if (existingEvent) {
    console.log(`[Webhook] Event ${event.id} already processed`);
    return NextResponse.json({ received: true, duplicate: true });
  }

  // If a previous attempt left a 'failed' row, clear it so the retry can
  // insert a fresh record below (the event_id would otherwise be unique).
  await supabase
    .from("stripe_webhook_events")
    .delete()
    .eq("event_id", event.id)
    .eq("status", "failed");

  // Extract metadata from event for organization context
  const eventData = event.data.object as unknown as Record<string, unknown>;
  const metadata = (eventData.metadata || {}) as Record<string, string>;
  const organizationId = metadata.organization_id;

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        await handleCheckoutCompleted(session, supabase);
        break;
      }

      case "customer.subscription.created":
      case "customer.subscription.updated": {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionUpdate(subscription, supabase);
        // Customer Portal "update payment method" lands here as a new
        // default_payment_method. If Stripe had given up on this subscription,
        // settle what it left open.
        const prev = (event.data as { previous_attributes?: Record<string, unknown> }).previous_attributes;
        if (event.type === "customer.subscription.updated" && prev && "default_payment_method" in prev) {
          await handlePaymentMethodReplaced(
            typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id,
            typeof subscription.default_payment_method === "string"
              ? subscription.default_payment_method
              : subscription.default_payment_method?.id ?? null,
            paymentMethodIdOf(prev.default_payment_method),
            { supabase, subscriptionId: subscription.id }
          );
        }
        break;
      }

      case "customer.updated": {
        // Same recovery, keyed off the customer-level default (portal flows
        // that don't touch the subscription directly).
        const customer = event.data.object as Stripe.Customer;
        const prev = (event.data as { previous_attributes?: Record<string, unknown> }).previous_attributes;
        if (prev && "invoice_settings" in prev) {
          const def = customer.invoice_settings?.default_payment_method;
          const prevSettings = prev.invoice_settings as { default_payment_method?: unknown } | null | undefined;
          await handlePaymentMethodReplaced(
            customer.id,
            typeof def === "string" ? def : def?.id ?? null,
            paymentMethodIdOf(prevSettings?.default_payment_method),
            { supabase }
          );
        }
        break;
      }

      case "customer.subscription.deleted": {
        const subscription = event.data.object as Stripe.Subscription;
        await handleSubscriptionDeleted(subscription, supabase);
        break;
      }

      case "invoice.created": {
        const invoice = event.data.object as InvoiceWithSubscription;
        await handleInvoiceCreated(invoice, supabase);
        break;
      }

      case "invoice.paid": {
        const invoice = event.data.object as InvoiceWithSubscription;
        await handleInvoicePaid(invoice, supabase);
        break;
      }

      case "invoice.payment_failed": {
        const invoice = event.data.object as InvoiceWithSubscription;
        await handleInvoiceFailed(invoice, supabase);
        break;
      }

      case "setup_intent.succeeded": {
        const setupIntent = event.data.object as Stripe.SetupIntent;
        await handleSetupIntentSucceeded(setupIntent, supabase);
        // Runs even when the line above found nothing left to do (a redelivery),
        // so a membership that failed to start last time gets another go.
        await startSponsoredForCardHolder(setupIntent, supabase);
        break;
      }

      case "payment_intent.succeeded": {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        await handlePaymentIntentSucceeded(paymentIntent, supabase);
        break;
      }

      case "payment_intent.payment_failed": {
        const paymentIntent = event.data.object as Stripe.PaymentIntent;
        await handlePaymentIntentFailed(paymentIntent, supabase);
        break;
      }

      default:
        console.log(`[Webhook] Unhandled event type: ${event.type}`);
    }

    // Record successful processing
    await supabase.from("stripe_webhook_events").insert({
      event_id: event.id,
      event_type: event.type,
      organization_id: organizationId || null,
      membership_id: metadata.membership_id || null,
      status: "processed",
      payload: event as unknown as Record<string, unknown>,
      processed_at: new Date().toISOString(),
    });

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error(`[Webhook] Error processing ${event.type}:`, error);

    // Record failed processing. PostgrestError and similar Supabase errors are
    // plain objects, not Error subclasses, so `String(err)` yields "[object
    // Object]". Extract the message defensively instead.
    const errorMessage = serializeError(error);

    await supabase.from("stripe_webhook_events").insert({
      event_id: event.id,
      event_type: event.type,
      organization_id: organizationId || null,
      membership_id: metadata.membership_id || null,
      status: "failed",
      payload: event as unknown as Record<string, unknown>,
      error_message: errorMessage,
      processed_at: new Date().toISOString(),
    });

    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
}

/** A payment method reference as it appears in event payloads: an id, an expanded object, or nothing. */
function paymentMethodIdOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
  return null;
}

/**
 * A customer put a new payment method on file. If Stripe had exhausted retries
 * on one of their subscriptions (dunning = leave past_due), point it at the new
 * method and pay the open invoices. Their other subscriptions still pinned to
 * the replaced card (a payer's relatives) move to the new one too. Never fails
 * the webhook: a decline on the new card is logged and the daily overdue cron
 * keeps chasing.
 */
async function handlePaymentMethodReplaced(
  customerId: string,
  paymentMethodId: string | null,
  previousPaymentMethodId: string | null = null,
  display?: { supabase: ReturnType<typeof createServiceRoleClient>; subscriptionId?: string }
) {
  if (display && paymentMethodId) {
    await syncDisplayedPaymentMethod(display.supabase, customerId, paymentMethodId, display.subscriptionId);
  }

  try {
    const result = await recoverPastDueSubscriptions({
      customerId,
      paymentMethodId,
      ...(previousPaymentMethodId ? { previousPaymentMethodId } : {}),
    });
    if (result.subscriptionsRepointed?.length) {
      console.log(
        `[Webhook] Moved ${result.subscriptionsRepointed.length} subscription(s) on ${customerId} to the new card`
      );
    }
    if (result.subscriptionsChecked > 0) {
      console.log(
        `[Webhook] Past-due recovery for ${customerId}: paid ${result.invoicesPaid.length} invoice(s)` +
          (result.invoicesFailed.length ? `, ${result.invoicesFailed.length} failed (${result.invoicesFailed[0].error})` : "")
      );
    }
  } catch (err) {
    console.error(`[Webhook] Past-due recovery failed for ${customerId}:`, err);
  }
}

/**
 * Keep memberships.payment_method (the card the portal and member page show)
 * in step with Stripe. A change made in Stripe's Customer Portal never passes
 * through our own setup flow, so nothing else writes it: the member kept
 * seeing the card they had just replaced.
 *
 * A subscription-level change touches that subscription's membership. A
 * customer-level change touches every membership billed to the customer (a
 * payer and the relatives they pay for). Never fails the webhook.
 */
async function syncDisplayedPaymentMethod(
  supabase: ReturnType<typeof createServiceRoleClient>,
  customerId: string,
  paymentMethodId: string,
  subscriptionId?: string
) {
  if (!stripe) return;
  try {
    const pm = await stripe.paymentMethods.retrieve(paymentMethodId);
    if (!pm) return;
    const details = describePaymentMethod(pm);
    if (!details) return;

    let query = supabase
      .from("memberships")
      .update({ payment_method: details, updated_at: new Date().toISOString() })
      .eq("stripe_customer_id", customerId);
    if (subscriptionId) query = query.eq("stripe_subscription_id", subscriptionId);

    const { error } = await query;
    if (error) {
      console.error(`[Webhook] Could not update the displayed payment method for ${customerId}:`, error);
    }
  } catch (err) {
    console.error(`[Webhook] Could not read payment method ${paymentMethodId} for ${customerId}:`, err);
  }
}

function serializeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object") {
    const o = err as Record<string, unknown>;
    if (typeof o.message === "string" && o.message) {
      const details =
        typeof o.details === "string" ? ` | details: ${o.details}` :
        typeof o.hint === "string" ? ` | hint: ${o.hint}` : "";
      const code = typeof o.code === "string" ? ` [${o.code}]` : "";
      return `${o.message}${code}${details}`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/**
 * Handle checkout.session.completed
 * When a subscription checkout completes, save the subscription ID to the membership
 * Also handles enrollment fee if included in the checkout
 */
async function handleCheckoutCompleted(
  session: Stripe.Checkout.Session,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  const metadata = session.metadata;

  if (!metadata?.membership_id) {
    console.log("[Webhook] checkout.session.completed - no membership_id in metadata");
    return;
  }

  if (session.mode === "subscription" && session.subscription) {
    const subscriptionId = typeof session.subscription === "string"
      ? session.subscription
      : session.subscription.id;

    console.log(`[Webhook] Saving subscription ${subscriptionId} to membership ${metadata.membership_id}`);

    // Check if enrollment fee was included in this checkout
    const includesEnrollmentFee = metadata.includes_enrollment_fee === "true";
    const enrollmentFeeAmountCents = metadata.enrollment_fee_amount_cents
      ? parseInt(metadata.enrollment_fee_amount_cents, 10)
      : null;

    // Build update object
    const membershipUpdate: Record<string, unknown> = {
      stripe_subscription_id: subscriptionId,
      auto_pay_enabled: true,
      subscription_status: "active",
      updated_at: new Date().toISOString(),
    };

    // If enrollment fee was included, mark it as paid
    let enrollmentPaymentId: string | null = null;
    if (includesEnrollmentFee) {
      membershipUpdate.enrollment_fee_status = "paid";
      console.log(`[Webhook] Marking enrollment fee as paid for membership ${metadata.membership_id}`);

      // Create enrollment fee payment record
      if (enrollmentFeeAmountCents && metadata.organization_id && metadata.member_id) {
        const enrollmentFeeAmount = enrollmentFeeAmountCents / 100;

        const { data: enrollmentPayment, error: paymentError } = await supabase
          .from("payments")
          .insert({
            organization_id: metadata.organization_id,
            membership_id: metadata.membership_id,
            member_id: metadata.member_id,
            type: "enrollment_fee",
            method: "stripe",
            status: "completed",
            amount: enrollmentFeeAmount,
            months_credited: 0, // Enrollment fee doesn't credit months
            notes: "Enrollment fee collected via Stripe Checkout (with subscription setup)",
            paid_at: new Date().toISOString(),
          })
          .select("id")
          .single();

        if (paymentError) {
          console.error("[Webhook] Failed to create enrollment fee payment record:", paymentError);
          // Don't throw - continue with membership update
        } else {
          enrollmentPaymentId = enrollmentPayment?.id ?? null;
          console.log(`[Webhook] Created enrollment fee payment record for ${metadata.membership_id}`);
        }
      }
    }

    // Fetch payment method details from the subscription so the UI can
    // display card brand / last4 immediately after checkout completes.
    if (stripe) {
      try {
        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const pmId = typeof subscription.default_payment_method === "string"
          ? subscription.default_payment_method
          : subscription.default_payment_method?.id;

        if (pmId) {
          const pm = await stripe.paymentMethods.retrieve(pmId);
          const pmDetails = describePaymentMethod(pm);

          membershipUpdate.payment_method = pmDetails;
          console.log(`[Webhook] Saved payment method (${pm.type} ****${pmDetails.last4}) for membership ${metadata.membership_id}`);

          // Back-fill stripe_payment_method_type on the enrollment fee payment
          if (enrollmentPaymentId) {
            await supabase
              .from("payments")
              .update({ stripe_payment_method_type: pm.type })
              .eq("id", enrollmentPaymentId);
          }
        }
      } catch (pmErr) {
        // Non-fatal — subscription is more important than card details
        console.error("[Webhook] Failed to fetch payment method details:", pmErr);
      }
    }

    const { error } = await supabase
      .from("memberships")
      .update(membershipUpdate)
      .eq("id", metadata.membership_id);

    if (error) {
      console.error("[Webhook] Failed to update membership:", error);
      throw error;
    }

    console.log(`[Webhook] Membership ${metadata.membership_id} updated with subscription${includesEnrollmentFee ? " and enrollment fee marked paid" : ""}`);

    // Mark onboarding invite as completed if one exists for this checkout session
    if (session.id) {
      try {
        const invite = await OnboardingInvitesService.getByCheckoutSessionId(session.id, supabase);
        if (invite) {
          await OnboardingInvitesService.recordFullPayment(invite.id, supabase);
          console.log(`[Webhook] Marked onboarding invite ${invite.id} as completed`);
        }
      } catch (err) {
        // Log but don't fail the webhook if invite update fails
        console.error("[Webhook] Failed to update onboarding invite:", err);
      }
    }
  }
}

/**
 * Handle customer.subscription.created/updated
 * Sync subscription status to local database
 */
async function handleSubscriptionUpdate(
  subscription: Stripe.Subscription,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  const metadata = subscription.metadata;

  if (!metadata?.membership_id) {
    console.log("[Webhook] subscription.updated - no membership_id in metadata");
    return;
  }

  // Map Stripe status to our status
  const statusMap: Record<Stripe.Subscription.Status, string> = {
    active: "active",
    trialing: "trialing",
    past_due: "past_due",
    canceled: "canceled",
    unpaid: "unpaid",
    incomplete: "incomplete",
    incomplete_expired: "incomplete_expired",
    paused: "paused",
  };

  const localStatus = statusMap[subscription.status] || subscription.status;

  console.log(`[Webhook] Updating subscription status to ${localStatus} for membership ${metadata.membership_id}`);

  let query = supabase
    .from("memberships")
    .update({
      stripe_subscription_id: subscription.id,
      subscription_status: localStatus,
      // past_due means Stripe is still retrying — auto-pay is still on.
      // Only flip off for terminal/paused states.
      auto_pay_enabled: !(
        ["canceled", "unpaid", "incomplete_expired", "paused"] as Stripe.Subscription.Status[]
      ).includes(subscription.status),
      updated_at: new Date().toISOString(),
    })
    .eq("id", metadata.membership_id);

  // A subscription that just died only speaks for the membership if the
  // membership still points at it. An abandoned attempt (e.g. a declined first
  // charge that expires a day later) carries the same membership_id as the
  // subscription that replaced it, and must not overwrite that link.
  if (subscription.status === "canceled" || subscription.status === "incomplete_expired") {
    query = query.or(staleSubscriptionGuard(subscription.id));
  }

  const { data: updated, error } = await query.select("id");

  if (error) {
    console.error("[Webhook] Failed to update membership subscription status:", error);
    throw error;
  }

  if (Array.isArray(updated) && updated.length === 0) {
    console.log(
      `[Webhook] Ignored ${localStatus} for ${subscription.id}: membership ${metadata.membership_id} is linked to a different subscription (or does not exist)`
    );
    return;
  }

  console.log(`[Webhook] Membership ${metadata.membership_id} subscription status updated to ${localStatus}`);
}

/**
 * PostgREST filter: the membership has no subscription linked, or is linked to
 * this one. Stripe subscription ids are [A-Za-z0-9_], safe to interpolate.
 */
function staleSubscriptionGuard(subscriptionId: string): string {
  return `stripe_subscription_id.is.null,stripe_subscription_id.eq.${subscriptionId}`;
}

/**
 * Handle customer.subscription.deleted
 * Mark subscription as canceled and CLEAR stripe_subscription_id
 */
async function handleSubscriptionDeleted(
  subscription: Stripe.Subscription,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  const metadata = subscription.metadata;

  if (!metadata?.membership_id) {
    console.log("[Webhook] subscription.deleted - no membership_id in metadata");
    return;
  }

  console.log(`[Webhook] Subscription deleted for membership ${metadata.membership_id}`);

  // IMPORTANT: Clear stripe_subscription_id so the record doesn't look tied to Stripe.
  // Only when the membership still points at THIS subscription (or at none): a
  // duplicate or replaced subscription being cancelled shares the membership_id
  // of the live one and must not turn the member's auto-pay off.
  const { data: updated, error } = await supabase
    .from("memberships")
    .update({
      stripe_subscription_id: null, // Clear the subscription ID
      subscription_status: "canceled",
      auto_pay_enabled: false,
      updated_at: new Date().toISOString(),
    })
    .eq("id", metadata.membership_id)
    .or(staleSubscriptionGuard(subscription.id))
    .select("id");

  if (error) {
    console.error("[Webhook] Failed to update membership after subscription deletion:", error);
    throw error;
  }

  if (Array.isArray(updated) && updated.length === 0) {
    console.log(
      `[Webhook] Ignored deletion of ${subscription.id}: membership ${metadata.membership_id} is linked to a different subscription (or does not exist)`
    );
    return;
  }

  console.log(`[Webhook] Membership ${metadata.membership_id} subscription cleared and marked as canceled`);
}

/**
 * Handle invoice.created
 * Sets application_fee_amount on subscription invoices for Connect accounts.
 * This ensures the platform keeps its fee when money is transferred to the org.
 *
 * Stripe fires this when a draft invoice is created for a subscription.
 * We update the invoice before it's finalized and charged.
 */
async function handleInvoiceCreated(
  invoice: InvoiceWithSubscription,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  if (!stripe) return;

  const subscriptionId = extractInvoiceSubscriptionId(invoice);

  // Only process subscription invoices
  if (!subscriptionId) {
    console.log("[Webhook] invoice.created - not a subscription invoice, skipping");
    return;
  }

  // Skip if invoice already has an application fee set
  if (invoice.application_fee_amount) {
    console.log("[Webhook] invoice.created - application_fee_amount already set, skipping");
    return;
  }

  // Look up membership by subscription ID. Payer fields feed the platform-fee
  // discount: the fee here must match what was baked into the subscription price.
  type FeeMembership = {
    id: string;
    organization_id: string;
    billing_frequency: string | null;
    payer_member_id?: string | null;
    payer_relationship?: string | null;
  };
  let membership: FeeMembership | null = null;
  const { data: membershipBySubId } = await supabase
    .from("memberships")
    .select("id, organization_id, billing_frequency, payer_member_id, payer_relationship")
    .eq("stripe_subscription_id", subscriptionId)
    .single();

  membership = membershipBySubId;

  // Fallback: if the subscription ID hasn't been written to the DB yet
  // (race condition during setup_intent.succeeded), use subscription metadata
  if (!membership) {
    const subMetadata = extractInvoiceSubscriptionMetadata(invoice);
    if (subMetadata.membership_id && subMetadata.organization_id) {
      console.log(`[Webhook] invoice.created - falling back to subscription metadata (membership_id: ${subMetadata.membership_id})`);
      membership = {
        id: subMetadata.membership_id,
        organization_id: subMetadata.organization_id,
        billing_frequency: subMetadata.billing_frequency || null,
      };
    }
  }

  // Fallback 2: line-item metadata (populated on our subscriptions)
  if (!membership) {
    const lineMeta = extractInvoiceLineMetadata(invoice);
    if (lineMeta.membership_id && lineMeta.organization_id) {
      console.log(`[Webhook] invoice.created - falling back to line-item metadata (membership_id: ${lineMeta.membership_id})`);
      membership = {
        id: lineMeta.membership_id,
        organization_id: lineMeta.organization_id,
        billing_frequency: lineMeta.billing_frequency || null,
      };
    }
  }

  if (!membership) {
    console.log(`[Webhook] invoice.created - no membership found for subscription ${subscriptionId}`);
    return;
  }

  // Metadata fallbacks don't carry payer fields — read them from the row, which
  // exists even when stripe_subscription_id hasn't been written yet.
  if (membership.payer_member_id === undefined) {
    const { data: payerRow } = await supabase
      .from("memberships")
      .select("payer_member_id, payer_relationship")
      .eq("id", membership.id)
      .maybeSingle();
    membership.payer_member_id = payerRow?.payer_member_id ?? null;
    membership.payer_relationship = payerRow?.payer_relationship ?? null;
  }

  // Get org's Connect and fee settings
  const { data: org } = await supabase
    .from("organizations")
    .select("stripe_connect_id, stripe_onboarded, platform_fees, pass_fees_to_member, platform_fee_discounts")
    .eq("id", membership.organization_id)
    .single();

  if (!org?.stripe_connect_id || !org.stripe_onboarded) {
    // No Connect account — nothing to split, platform holds all funds
    console.log("[Webhook] invoice.created - org has no Connect account, skipping fee split");
    return;
  }

  // Calculate fees based on the invoice amount
  const invoiceAmountCents = invoice.amount_due || 0;
  if (invoiceAmountCents <= 0) {
    console.log("[Webhook] invoice.created - $0 invoice, skipping");
    return;
  }

  const billingFrequency = (membership.billing_frequency || "monthly") as BillingFrequency;
  const platformFeeDollars = resolvePlatformFee(
    {
      platformFees: org.platform_fees as PlatformFees | null,
      platformFeeDiscounts: org.platform_fee_discounts as PlatformFeeDiscounts | null,
      payerMemberId: membership.payer_member_id,
      payerRelationship: membership.payer_relationship,
    },
    billingFrequency
  );
  const passFeesToMember = org.pass_fees_to_member || false;

  // Determine the base amount for fee calculation
  // In both modes, the invoice amount includes the platform fee, so we reverse calculate
  const baseAmountCents = reverseCalculateBaseAmount(invoiceAmountCents, platformFeeDollars, passFeesToMember);

  const fees = calculateFees(baseAmountCents, platformFeeDollars, passFeesToMember);

  console.log(`[Webhook] Setting application_fee_amount on invoice ${invoice.id}`, {
    invoiceAmount: invoiceAmountCents,
    applicationFee: fees.applicationFeeCents,
    platformFee: fees.platformFeeCents,
    stripeFee: fees.stripeFeeCents,
    orgReceives: fees.netAmountCents,
  });

  try {
    await stripe.invoices.update(invoice.id, {
      application_fee_amount: fees.applicationFeeCents,
    });
    console.log(`[Webhook] application_fee_amount set to ${fees.applicationFeeCents} cents on invoice ${invoice.id}`);
  } catch (err) {
    // If the invoice is already finalized we can't update it — log but don't fail the webhook
    console.error(`[Webhook] Failed to set application_fee_amount on invoice ${invoice.id}:`, err);
  }
}

/**
 * Handle invoice.paid
 * Creates a payment record and routes through settlePayment engine
 */
async function handleInvoicePaid(
  invoice: InvoiceWithSubscription,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  // Get membership_id from metadata — try multiple sources since Stripe doesn't
  // always copy subscription metadata onto the invoice object itself.
  let membershipId = (invoice.metadata as Record<string, string>)?.membership_id;
  let organizationId = (invoice.metadata as Record<string, string>)?.organization_id;
  let memberId = (invoice.metadata as Record<string, string>)?.member_id;

  // Fallback 1: subscription metadata (legacy + new shape)
  if (!membershipId) {
    const subMeta = extractInvoiceSubscriptionMetadata(invoice);
    membershipId = membershipId || subMeta.membership_id;
    organizationId = organizationId || subMeta.organization_id;
    memberId = memberId || subMeta.member_id;
  }

  // Fallback 2: first line item metadata
  if (!membershipId) {
    const lineMeta = extractInvoiceLineMetadata(invoice);
    membershipId = membershipId || lineMeta.membership_id;
    organizationId = organizationId || lineMeta.organization_id;
    memberId = memberId || lineMeta.member_id;
  }

  // Fallback 3: look up from subscription if still not found
  if (!membershipId) {
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    if (subscriptionId) {
      const { data: membership } = await supabase
        .from("memberships")
        .select("id, organization_id, member_id, billing_frequency, plan:plans(pricing)")
        .eq("stripe_subscription_id", subscriptionId)
        .single();

      if (membership) {
        membershipId = membership.id;
        organizationId = membership.organization_id;
        memberId = membership.member_id;
      }
    }
  }

  if (!membershipId || !organizationId) {
    console.log("[Webhook] invoice.paid - could not determine membership_id or organization_id");
    return;
  }

  // Skip $0 invoices (setup fees, etc.)
  if (!invoice.amount_paid || invoice.amount_paid <= 0) {
    console.log("[Webhook] invoice.paid - skipping $0 invoice");
    return;
  }

  // Check if this invoice includes enrollment fee (from subscription metadata)
  // We need to subtract it since enrollment fee is handled separately in checkout.session.completed
  let enrollmentFeeAmountCents = 0;
  const subscriptionMetadata = extractInvoiceSubscriptionMetadata(invoice);
  if (subscriptionMetadata.includes_enrollment_fee === "true" && invoice.billing_reason === "subscription_create") {
    // This is the first invoice with enrollment fee - we need to exclude it from dues calculation
    enrollmentFeeAmountCents = subscriptionMetadata.enrollment_fee_amount_cents
      ? parseInt(subscriptionMetadata.enrollment_fee_amount_cents, 10)
      : 0;
    console.log(`[Webhook] First invoice includes enrollment fee of ${enrollmentFeeAmountCents} cents - will exclude from dues`);
  }

  // Calculate dues amount (total paid minus enrollment fee if applicable)
  const totalAmountCents = invoice.amount_paid;
  const duesAmountCents = totalAmountCents - enrollmentFeeAmountCents;

  // If after subtracting enrollment fee there's nothing left for dues, skip
  if (duesAmountCents <= 0) {
    console.log("[Webhook] invoice.paid - no dues amount after enrollment fee, skipping");
    return;
  }

  const amount = duesAmountCents / 100;

  // Resolve the payment intent BEFORE looking anything up. Newer Stripe API
  // versions (Basil/Clover) omit it from the invoice.paid payload, so re-fetch
  // with payments expanded. Without it the lookups below cannot see a row that
  // was pre-created for this charge (ACH in transit), and a second row gets
  // inserted beside it while the first sits in "processing" forever.
  let paymentIntentId = extractInvoicePaymentIntentId(invoice);
  if (!paymentIntentId && stripe) {
    try {
      const fresh = (await stripe.invoices.retrieve(invoice.id, {
        expand: ["payments"],
      })) as InvoiceWithSubscription;
      paymentIntentId = extractInvoicePaymentIntentId(fresh);
    } catch {
      // Non-fatal — matching falls back to the invoice id, and a new row will lack a PI id.
    }
  }

  console.log(`[Webhook] Invoice paid: $${amount} for membership ${membershipId}`);

  // Check if dues for this invoice were already recorded (idempotency at payment level).
  // Dues rows only: an enrollment fee collected on the same first invoice shares
  // its payment intent, and must not make the dues look already paid.
  const sameCharge = [`stripe_invoice_id.eq.${invoice.id}`];
  if (paymentIntentId) sameCharge.push(`stripe_payment_intent_id.eq.${paymentIntentId}`);

  const { data: existingCompleted } = await supabase
    .from("payments")
    .select("id")
    .or(sameCharge.join(","))
    .eq("membership_id", membershipId)
    .eq("type", "dues")
    .eq("status", "completed")
    .limit(1)
    .maybeSingle();

  if (existingCompleted) {
    console.log(`[Webhook] Payment already exists for this invoice (payment_id: ${existingCompleted.id})`);
    return;
  }

  // Check if a pending payment was pre-created (e.g. ACH in transit from setup_intent.succeeded).
  // If so, settle it instead of creating a duplicate.
  if (paymentIntentId) {
    const { data: pendingPayment } = await supabase
      .from("payments")
      .select("id, notes")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .eq("membership_id", membershipId)
      .eq("type", "dues")
      .in("status", ["pending", "processing"])
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (pendingPayment) {
      console.log(`[Webhook] Found pending payment ${pendingPayment.id} for intent ${paymentIntentId}, settling`);
      const pendingNotes = typeof pendingPayment.notes === "string" ? pendingPayment.notes : null;
      const result = await settlePayment({
        paymentId: pendingPayment.id,
        method: "stripe",
        paidAt: new Date().toISOString(),
        // settlePayment overwrites notes; keep the invoice reference the row was created with.
        ...(pendingNotes ? { notes: pendingNotes.replace(" (ACH processing)", "") } : {}),
        stripePaymentIntentId: paymentIntentId,
        supabase,
      });

      if (!result.success) {
        console.error("[Webhook] Failed to settle pending payment:", result.error);
        throw new Error(result.error || "Settlement failed");
      }

      // Tie the row to its invoice so a redelivery matches it by invoice id too.
      const { error: linkError } = await supabase
        .from("payments")
        .update({ stripe_invoice_id: invoice.id })
        .eq("id", pendingPayment.id);
      if (linkError) {
        console.error(`[Webhook] Settled payment ${pendingPayment.id} but could not record its invoice id:`, linkError);
      }

      console.log(`[Webhook] Payment settled: ${pendingPayment.id}, new paid_months: ${result.newPaidMonths}, status: ${result.newStatus}`);
      return;
    }
  }

  // Fallback: find orphaned processing payments that were created without a PI
  // (ACH/Link payments where PI wasn't available on the invoice at creation time)
  const { data: orphanedProcessing } = await supabase
    .from("payments")
    .select("id")
    .eq("membership_id", membershipId)
    .eq("method", "stripe")
    .in("status", ["pending", "processing"])
    .is("stripe_payment_intent_id", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (orphanedProcessing) {
    console.log(`[Webhook] Found orphaned processing payment ${orphanedProcessing.id} (no PI) for membership ${membershipId}, settling with PI ${paymentIntentId}`);
    const result = await settlePayment({
      paymentId: orphanedProcessing.id,
      method: "stripe",
      paidAt: new Date().toISOString(),
      stripePaymentIntentId: paymentIntentId,
      supabase,
    });

    if (!result.success) {
      console.error("[Webhook] Failed to settle orphaned payment:", result.error);
      throw new Error(result.error || "Settlement failed");
    }

    console.log(`[Webhook] Orphaned payment settled: ${orphanedProcessing.id}, new paid_months: ${result.newPaidMonths}, status: ${result.newStatus}`);
    return;
  }

  // Get membership details for months calculation
  const { data: membershipData } = await supabase
    .from("memberships")
    .select("billing_frequency, payer_member_id, payer_relationship, plan:plans(pricing)")
    .eq("id", membershipId)
    .single();

  if (!membershipData) {
    console.error("[Webhook] Membership not found:", membershipId);
    return;
  }

  // Get organization for timezone, platform fees, and fee settings
  const { data: org } = await supabase
    .from("organizations")
    .select("timezone, platform_fees, stripe_connect_id, pass_fees_to_member, platform_fee_discounts")
    .eq("id", organizationId)
    .single();

  const orgTimezone = org?.timezone || "America/Los_Angeles";
  const isConnectPayment = !!org?.stripe_connect_id;
  const passFeesToMember = org?.pass_fees_to_member || false;
  const today = getTodayInOrgTimezone(orgTimezone);

  // Resolve billing frequency first so we can get the correct per-frequency platform fee
  const billingFrequency = membershipData.billing_frequency as BillingFrequency;
  const platformFeeDollars = resolvePlatformFee(
    {
      platformFees: org?.platform_fees as PlatformFees | null,
      platformFeeDiscounts: org?.platform_fee_discounts as PlatformFeeDiscounts | null,
      payerMemberId: membershipData.payer_member_id,
      payerRelationship: membershipData.payer_relationship,
    },
    billingFrequency
  );

  // Determine base amount (dues) vs total charged
  // In both modes, the charge includes the platform fee, so we always reverse calculate
  const chargeAmountCents = Math.round(amount * 100);
  const baseAmountCents = reverseCalculateBaseAmount(chargeAmountCents, platformFeeDollars, passFeesToMember);
  const baseAmount = baseAmountCents / 100;

  // Type assertion for joined plan data
  const planData = membershipData.plan as unknown as { pricing: { monthly: number; biannual: number; annual: number } } | { pricing: { monthly: number; biannual: number; annual: number } }[] | null;
  const planPricing = Array.isArray(planData)
    ? planData[0]?.pricing
    : planData?.pricing;

  let monthsCredited = 1;
  if (planPricing) {
    // Determine months from base amount vs plan pricing
    const monthlyPrice = planPricing.monthly || 0;
    const biannualPrice = planPricing.biannual || 0;
    const annualPrice = planPricing.annual || 0;

    if (monthlyPrice > 0 && Math.abs(baseAmount - monthlyPrice) < 1) {
      monthsCredited = 1;
    } else if (biannualPrice > 0 && Math.abs(baseAmount - biannualPrice) < 1) {
      monthsCredited = 6;
    } else if (annualPrice > 0 && Math.abs(baseAmount - annualPrice) < 1) {
      monthsCredited = 12;
    } else {
      // Fallback: use billing frequency
      switch (billingFrequency) {
        case "monthly":
          monthsCredited = 1;
          break;
        case "biannual":
          monthsCredited = 6;
          break;
        case "annual":
          monthsCredited = 12;
          break;
      }
    }
  }

  // Generate invoice metadata
  const invoiceMetadata = await generateAdHocInvoiceMetadata(
    organizationId,
    today,
    monthsCredited,
    orgTimezone,
    supabase
  );

  // Calculate fees using org's settings
  const fees = calculateFees(baseAmountCents, platformFeeDollars, passFeesToMember);
  const stripeFee = fees.breakdown.stripeFee;
  const platformFee = fees.breakdown.platformFee;
  const netAmount = fees.netAmountCents / 100;
  const totalCharged = fees.breakdown.chargeAmount;

  // Build notes
  let notes = `Stripe subscription payment - Invoice ${invoice.number || invoice.id}`;
  if (passFeesToMember) {
    notes += ` | Base: $${baseAmount.toFixed(2)} + Fees: $${fees.breakdown.totalFees.toFixed(2)}`;
  }
  if (isConnectPayment) {
    notes += " (via Connect)";
  }

  // Resolved at the top of this handler (re-fetched when the payload omits it),
  // so the row can be linked back to Stripe and refunded in-app.
  const resolvedPaymentIntentId = paymentIntentId;

  // Derive payment method type + charge id from the payment intent
  let invoicePaymentMethodType: string | null = null;
  let invoiceChargeId: string | null = null;
  if (stripe && resolvedPaymentIntentId) {
    try {
      const pi = await stripe.paymentIntents.retrieve(resolvedPaymentIntentId);
      invoiceChargeId =
        typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id ?? null;
      const pmId = typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id;
      if (pmId) {
        const pm = await stripe.paymentMethods.retrieve(pmId);
        invoicePaymentMethodType = pm.type ?? null;
      }
    } catch {
      // Non-fatal — continue without payment method type
    }
  }

  // Create payment record
  const { data: newPayment, error: paymentError } = await supabase
    .from("payments")
    .insert({
      organization_id: organizationId,
      membership_id: membershipId,
      member_id: memberId,
      type: "dues",
      method: "stripe" as PaymentMethod,
      status: "pending", // Will be settled below
      amount: baseAmount, // Base dues amount
      stripe_fee: stripeFee,
      platform_fee: platformFee,
      total_charged: totalCharged, // What member actually paid
      net_amount: netAmount, // What org receives
      months_credited: monthsCredited,
      invoice_number: invoiceMetadata.invoiceNumber,
      due_date: invoiceMetadata.dueDate,
      period_start: invoiceMetadata.periodStart,
      period_end: invoiceMetadata.periodEnd,
      period_label: invoiceMetadata.periodLabel,
      stripe_payment_intent_id: resolvedPaymentIntentId,
      stripe_charge_id: invoiceChargeId,
      stripe_invoice_id: invoice.id,
      stripe_payment_method_type: invoicePaymentMethodType,
      notes,
    })
    .select()
    .single();

  if (paymentError || !newPayment) {
    console.error("[Webhook] Failed to create payment record:", paymentError);
    throw paymentError;
  }

  console.log(`[Webhook] Created payment ${newPayment.id}, now settling via engine`);

  // Settle payment through the billing engine
  const result = await settlePayment({
    paymentId: newPayment.id,
    method: "stripe",
    paidAt: new Date().toISOString(),
    stripePaymentIntentId: resolvedPaymentIntentId,
    supabase,
  });

  if (!result.success) {
    console.error("[Webhook] Failed to settle payment:", result.error);
    throw new Error(result.error || "Settlement failed");
  }

  console.log(`[Webhook] Payment settled: ${newPayment.id}, new paid_months: ${result.newPaidMonths}, status: ${result.newStatus}`);
  if (result.becameEligible) {
    console.log(`[Webhook] Membership ${membershipId} became ELIGIBLE!`);
  }
}

/**
 * Handle invoice.payment_failed
 * Log the failure and update membership status
 */
async function handleInvoiceFailed(
  invoice: InvoiceWithSubscription,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  // Resolve membership_id / organization_id / member_id using the same cascade
  // as invoice.paid so we don't bail on new-shape invoices.
  let membershipId = (invoice.metadata as Record<string, string>)?.membership_id;
  let organizationId = (invoice.metadata as Record<string, string>)?.organization_id;
  let memberId = (invoice.metadata as Record<string, string>)?.member_id;

  if (!membershipId) {
    const subMeta = extractInvoiceSubscriptionMetadata(invoice);
    membershipId = membershipId || subMeta.membership_id;
    organizationId = organizationId || subMeta.organization_id;
    memberId = memberId || subMeta.member_id;
  }

  if (!membershipId) {
    const lineMeta = extractInvoiceLineMetadata(invoice);
    membershipId = membershipId || lineMeta.membership_id;
    organizationId = organizationId || lineMeta.organization_id;
    memberId = memberId || lineMeta.member_id;
  }

  if (!membershipId) {
    const subscriptionId = extractInvoiceSubscriptionId(invoice);
    if (subscriptionId) {
      const { data: membership } = await supabase
        .from("memberships")
        .select("id, organization_id, member_id")
        .eq("stripe_subscription_id", subscriptionId)
        .single();
      if (membership) {
        membershipId = membership.id;
        organizationId = membership.organization_id;
        memberId = membership.member_id;
      }
    }
  }

  if (!membershipId) {
    console.log("[Webhook] invoice.payment_failed - could not determine membership_id");
    return;
  }

  const amount = (invoice.amount_due || 0) / 100;
  console.log(`[Webhook] Invoice payment failed: $${amount} for membership ${membershipId}`);

  // Update subscription status to reflect payment issue.
  // Only while a subscription is still attached: on the final retry Stripe fires
  // subscription.deleted alongside this event, and we must not overwrite "canceled".
  const { error } = await supabase
    .from("memberships")
    .update({
      subscription_status: "past_due",
      updated_at: new Date().toISOString(),
    })
    .eq("id", membershipId)
    .not("stripe_subscription_id", "is", null);

  if (error) {
    console.error("[Webhook] Failed to update membership after payment failure:", error);
  }

  // Derive payment method type from the invoice's payment intent (legacy or new shape)
  let failedPaymentMethodType: string | null = null;
  let failedPiId = extractInvoicePaymentIntentId(invoice);

  // Newer Stripe API versions (2025-06-30 Basil / 2026-01-28 Clover) omit the PI
  // on invoice.payment_failed payloads — re-fetch with payments expanded so the
  // failed payment record can be linked back to Stripe.
  if (!failedPiId && stripe) {
    try {
      const fresh = (await stripe.invoices.retrieve(invoice.id, {
        expand: ["payments"],
      })) as InvoiceWithSubscription;
      failedPiId = extractInvoicePaymentIntentId(fresh);
    } catch {
      // Non-fatal — record will lack PI ID but still be logged.
    }
  }

  if (stripe && failedPiId) {
    try {
      const pi = await stripe.paymentIntents.retrieve(failedPiId);
      const pmId = typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id;
      if (pmId) {
        const pm = await stripe.paymentMethods.retrieve(pmId);
        failedPaymentMethodType = pm.type ?? null;
      }
    } catch {
      // Non-fatal
    }
  }

  const failureMessage =
    invoice.last_finalization_error?.message ||
    (stripe && failedPiId
      ? await stripe.paymentIntents.retrieve(failedPiId).then(
          (pi) => pi.last_payment_error?.message || null,
          () => null
        )
      : null) ||
    "Unknown error";

  // Create failed payment record for audit trail (idempotent on stripe_payment_intent_id)
  if (failedPiId) {
    const { data: existingFailed } = await supabase
      .from("payments")
      .select("id")
      .eq("stripe_payment_intent_id", failedPiId)
      .eq("status", "failed")
      .maybeSingle();
    if (existingFailed) {
      // Stripe retries reuse the same PI — refresh the existing row with the
      // latest decline reason so admins see the current failure mode, not the
      // one from the first attempt.
      await supabase
        .from("payments")
        .update({
          stripe_payment_method_type: failedPaymentMethodType,
          notes: `Payment failed - ${failureMessage}`,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existingFailed.id);
    } else {
      await supabase.from("payments").insert({
        organization_id: organizationId,
        membership_id: membershipId,
        member_id: memberId,
        type: "dues",
        method: "stripe",
        status: "failed",
        amount,
        total_charged: amount,
        net_amount: 0,
        months_credited: 0,
        stripe_payment_intent_id: failedPiId,
        stripe_payment_method_type: failedPaymentMethodType,
        notes: `Payment failed - ${failureMessage}`,
      });
    }
  } else {
    await supabase.from("payments").insert({
      organization_id: organizationId,
      membership_id: membershipId,
      member_id: memberId,
      type: "dues",
      method: "stripe",
      status: "failed",
      amount,
      total_charged: amount,
      net_amount: 0,
      months_credited: 0,
      stripe_payment_method_type: failedPaymentMethodType,
      notes: `Payment failed - ${failureMessage}`,
    });
  }

  // Send failure email so the member can update their card / retry.
  //
  // Stripe retries a failed invoice several times over ~2 weeks and fires this
  // event on EVERY attempt (Hedayat got nine in fourteen days). One email on
  // the first failure, one when Stripe gives up, silence in between.
  const attemptCount = invoice.attempt_count ?? 1;
  const isFinalAttempt = invoice.next_payment_attempt === null || invoice.next_payment_attempt === undefined;
  if (attemptCount > 1 && !isFinalAttempt) {
    console.log(`[Webhook] Skipping payment-failed email for invoice ${invoice.id} (attempt ${attemptCount}, Stripe will retry)`);
    return;
  }

  try {
    const { data: member } = await supabase
      .from("members")
      .select("first_name, middle_name, last_name, email, preferred_language")
      .eq("id", memberId)
      .single();
    const memberFullName = member
      ? [member.first_name, member.middle_name, member.last_name].filter(Boolean).join(" ")
      : "";

    let recipient: { id: string; email: string; name: string; language: "en" | "fa" } | null = member?.email
      ? {
          id: memberId!,
          email: member.email,
          name: memberFullName,
          language: (member.preferred_language as "en" | "fa") || "en",
        }
      : null;
    let payingForName: string | undefined;

    // A sponsored member's dues come off their payer's card, so the payer is
    // the one who can fix it. Most sponsored members have no email at all,
    // which used to mean nobody heard about the failure.
    const { data: sponsorship } = await supabase
      .from("memberships")
      .select("payer_member_id")
      .eq("id", membershipId)
      .maybeSingle();
    if (sponsorship?.payer_member_id) {
      const { data: payer } = await supabase
        .from("members")
        .select("id, first_name, middle_name, last_name, email, preferred_language")
        .eq("id", sponsorship.payer_member_id)
        .maybeSingle();
      if (payer?.email) {
        recipient = {
          id: payer.id as string,
          email: payer.email as string,
          name: [payer.first_name, payer.middle_name, payer.last_name].filter(Boolean).join(" "),
          language: (payer.preferred_language as "en" | "fa") || "en",
        };
        payingForName = memberFullName || undefined;
      }
    }

    if (recipient) {
      await sendPaymentFailedEmail({
        to: recipient.email,
        memberName: recipient.name,
        memberId: recipient.id,
        organizationId: organizationId!,
        amount: amount.toFixed(2), // template supplies the "$"
        failureReason: failureMessage,
        language: recipient.language,
        payingForName,
      });
      console.log(`[Webhook] Sent payment-failed email to ${recipient.email}${payingForName ? " (sponsor)" : ""}`);
    }
  } catch (emailErr) {
    console.error("[Webhook] Failed to send payment-failed email:", emailErr);
  }
}

/**
 * Handle setup_intent.succeeded
 *
 * After a member completes our self-hosted payment page, Stripe fires this
 * event. We use the confirmed payment method to:
 * 1. Create a Stripe subscription for recurring dues
 * 2. Charge the enrollment fee (if applicable) as a one-off PaymentIntent
 * 3. Update the membership record with subscription + payment method details
 * 4. Mark the onboarding invite as completed
 */
async function handleSetupIntentSucceeded(
  setupIntent: Stripe.SetupIntent,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  if (!stripe) return;

  const metadata = setupIntent.metadata;
  if (!metadata?.membership_id || !metadata?.organization_id) {
    console.log("[Webhook] setup_intent.succeeded - no membership_id/organization_id in metadata, skipping");
    return;
  }

  const {
    membership_id: membershipId,
    member_id: memberId,
    organization_id: organizationId,
    plan_name: planName,
    dues_amount_cents: duesAmountCentsStr,
    enrollment_fee_amount_cents: enrollmentFeeAmountCentsStr,
    billing_frequency: billingFrequency,
    pass_fees_to_member: passFeesToMemberStr,
    stripe_connect_account_id: stripeConnectAccountId,
  } = metadata;

  // Idempotency: check if onboarding invite already completed
  const existingInvite = await OnboardingInvitesService.getBySetupIntentId(setupIntent.id, supabase);
  if (existingInvite?.status === "completed") {
    console.log(`[Webhook] SetupIntent ${setupIntent.id} already processed (invite ${existingInvite.id} completed)`);
    return;
  }

  // Check if subscription already exists for this membership
  const { data: existingMembership } = await supabase
    .from("memberships")
    .select("stripe_subscription_id")
    .eq("id", membershipId)
    .single();

  if (existingMembership?.stripe_subscription_id) {
    console.log(`[Webhook] Membership ${membershipId} already has subscription ${existingMembership.stripe_subscription_id}, skipping`);
    // Still mark invite completed if it exists
    if (existingInvite) {
      await OnboardingInvitesService.recordFullPayment(existingInvite.id, supabase);
    }
    return;
  }

  // Lock the membership while its subscription is created. The check above and
  // the save further down are seconds apart; a sponsor saving a card through a
  // different link at that moment starts this same membership (see
  // startSponsoredForCardHolder) and without the lock both would charge.
  let claimed = true;
  try {
    claimed = await claimAutoPayStart(membershipId, supabase);
  } catch (claimError) {
    // The lock guards a rare race; a card setup must never fail because of it.
    console.error(`[Webhook] Could not take the auto-pay lock on membership ${membershipId}, continuing:`, claimError);
  }
  if (!claimed) {
    // Stripe redelivers. By then the other request has saved its subscription
    // and the check above ends this one.
    throw new Error(
      `Membership ${membershipId} could not be locked: another request is starting its auto-pay, or it no longer exists`
    );
  }

  const paymentMethodId = typeof setupIntent.payment_method === "string"
    ? setupIntent.payment_method
    : setupIntent.payment_method?.id;

  if (!paymentMethodId) {
    console.error("[Webhook] setup_intent.succeeded - no payment_method on SetupIntent");
    throw new Error("No payment method on SetupIntent");
  }

  const customerId = typeof setupIntent.customer === "string"
    ? setupIntent.customer
    : setupIntent.customer?.id;

  if (!customerId) {
    console.error("[Webhook] setup_intent.succeeded - no customer on SetupIntent");
    throw new Error("No customer on SetupIntent");
  }

  // Set as customer default payment method
  const customer = await stripe.customers.update(customerId, {
    invoice_settings: { default_payment_method: paymentMethodId },
  });
  const customerEmail = !customer.deleted ? customer.email : null;

  // Get payment method details for display
  const pm = await stripe.paymentMethods.retrieve(paymentMethodId);
  const pmDetails = describePaymentMethod(pm);

  // Parse metadata values
  const enrollmentFeeAmountCents = parseInt(enrollmentFeeAmountCentsStr || "0", 10);
  const passFeesToMember = passFeesToMemberStr === "true";

  // Read CURRENT billing frequency & dues from DB instead of relying solely on
  // SetupIntent metadata, which can become stale if admin changes frequency after
  // the payment link was sent.
  const { data: currentMembership } = await supabase
    .from("memberships")
    .select("billing_frequency, next_payment_due, payer_member_id, payer_relationship, plan:plans(pricing, name)")
    .eq("id", membershipId)
    .single();

  const currentPlan = currentMembership?.plan
    ? (Array.isArray(currentMembership.plan) ? currentMembership.plan[0] : currentMembership.plan)
    : null;
  const freq = ((currentMembership?.billing_frequency || billingFrequency || "monthly") as BillingFrequency);
  const duesAmountCents = currentPlan?.pricing?.[freq]
    ? Math.round(currentPlan.pricing[freq] * 100)
    : parseInt(duesAmountCentsStr || "0", 10);

  // Get org for fee calculation
  const { data: org } = await supabase
    .from("organizations")
    .select("timezone, platform_fees, stripe_connect_id, stripe_onboarded, pass_fees_to_member, pass_fees_on_enrollment, platform_fee_discounts")
    .eq("id", organizationId)
    .single();

  // Is the member already paid through a future date? The ledger's date wins
  // over the copy the link was sent with, so a paid-through date set after the
  // link went out is still honored.
  const { memberIsCurrent, nextPaymentDue: nextPaymentDueStr } = resolveSetupSchedule({
    ledgerNextPaymentDue: currentMembership?.next_payment_due,
    linkSaysCurrent: metadata.member_is_current === "true",
    linkNextPaymentDue: metadata.next_payment_due,
    today: getTodayInOrgTimezone(org?.timezone || "America/Los_Angeles"),
  });

  // Payer-relationship discount. The payer is saved on the row before the link
  // goes out (payer route path B / setup-link), so the row is the source of truth;
  // SetupIntent metadata is only a fallback for the payer id.
  const feeContext = {
    platformFees: org?.platform_fees as PlatformFees | null,
    platformFeeDiscounts: org?.platform_fee_discounts as PlatformFeeDiscounts | null,
    payerMemberId: currentMembership?.payer_member_id ?? metadata.payer_member_id ?? null,
    payerRelationship: currentMembership?.payer_relationship ?? null,
  };
  const platformFeeDollars = resolvePlatformFee(feeContext, freq);

  // Determine trial_end if member is current
  let trialEnd: number | undefined;
  if (memberIsCurrent && nextPaymentDueStr) {
    const te = Math.floor(new Date(nextPaymentDueStr + "T00:00:00").getTime() / 1000);
    const minTrialEnd = Math.floor(Date.now() / 1000) + 48 * 3600;
    if (te > minTrialEnd) {
      trialEnd = te;
      console.log(`[Webhook] Member is current - deferring first charge to ${nextPaymentDueStr} (trial_end: ${te})`);
    } else {
      console.log(`[Webhook] Member is current but next_payment_due (${nextPaymentDueStr}) is too soon for trial, charging immediately`);
    }
  }

  // Payer metadata from SetupIntent
  const payerMemberId = metadata.payer_member_id;
  const payerForMemberName = metadata.payer_for_member_name;

  const connectId = stripeConnectAccountId || org?.stripe_connect_id;
  const connectEnabled = !!(connectId && org?.stripe_onboarded);

  // ---------------------------------------------------------------------------
  // Past dues. The link carried the admin-approved month count; re-derive what
  // is owed NOW and never collect more than that (member may have paid cash
  // since the link went out). Charged before the subscription is created so
  // the ledger settles before the first invoice.paid can race it. A decline
  // here does not block the subscription: going-forward auto-pay still starts
  // and the failed back_dues row is flagged for the admin.
  // ---------------------------------------------------------------------------
  const orgTimezone = org?.timezone || "America/Los_Angeles";
  const owedMonths = memberIsCurrent
    ? 0
    : monthsOwed(currentMembership?.next_payment_due, getTodayInOrgTimezone(orgTimezone));
  const arrearsRequested = metadata.arrears_months !== undefined ? parseInt(metadata.arrears_months, 10) : 0;
  const arrearsMonths = clampArrearsMonths(arrearsRequested, owedMonths);
  const waivedMonths = metadata.arrears_months !== undefined ? owedMonths - arrearsMonths : 0;

  if ((arrearsMonths > 0 || waivedMonths > 0) && memberId) {
    const arrearsResult = await chargeArrears({
      stripe,
      supabase,
      organizationId,
      membershipId,
      memberId,
      customerId,
      paymentMethodId,
      paymentMethodType: pm.type,
      receiptEmail: customerEmail,
      planName: planName || "Membership",
      monthlyDuesCents: Math.round((currentPlan?.pricing?.monthly || 0) * 100),
      platformFeeMonthlyDollars: resolvePlatformFee(feeContext, "monthly"),
      passFeesToMember,
      connectAccountId: connectEnabled ? connectId : null,
      nextPaymentDue: currentMembership?.next_payment_due ?? null,
      arrearsMonths,
      waivedMonths,
      origin: "at card setup",
    });
    console.log(`[Webhook] Past dues for membership ${membershipId}: ${arrearsResult.status}, charged ${arrearsResult.chargedMonths}, waived ${arrearsResult.waivedMonths}`);
  }

  // Create subscription using shared helper
  console.log(`[Webhook] Creating subscription for membership ${membershipId}`);
  const { subscription } = await createMembershipSubscription({
    customerId,
    paymentMethodId,
    membershipId,
    memberId,
    organizationId,
    planName: planName || "Membership",
    duesAmountCents,
    billingFrequency: freq,
    passFeesToMember,
    platformFeeDollars,
    stripeConnectAccountId: connectId && org?.stripe_onboarded ? connectId : undefined,
    stripeConnectOnboarded: org?.stripe_onboarded ?? false,
    trialEnd,
    payerMemberId,
    payerForMemberName,
  });
  console.log(`[Webhook] Created subscription ${subscription.id} (status: ${subscription.status}) for membership ${membershipId}`);

  // Build membership update
  const isTrialing = subscription.status === "trialing";
  // Anchor billing day to subscription creation date (not when payment clears).
  // This keeps ACH members on a predictable cycle regardless of bank processing time.
  const subscriptionCreatedDate = new Date(subscription.created * 1000);
  const orgTimezoneForBilling = org?.timezone || "America/Los_Angeles";
  const subscriptionDay = Math.min(
    parseInt(subscriptionCreatedDate.toLocaleDateString("en-US", { day: "numeric", timeZone: orgTimezoneForBilling })),
    28
  );
  const membershipUpdate: Record<string, unknown> = {
    stripe_subscription_id: subscription.id,
    auto_pay_enabled: true,
    subscription_status: isTrialing ? "trialing" : "active",
    payment_method: pmDetails,
    // A member who was already paid up starts billing on their existing due
    // date (trial_end above), so that date is the anchor. Using the day they
    // happened to save the card put the ledger's next due date days away from
    // the day Stripe actually charges.
    billing_anniversary_day:
      trialEnd && nextPaymentDueStr
        ? Math.min(parseInt(nextPaymentDueStr.slice(8, 10), 10), 28)
        : subscriptionDay,
    autopay_start_claimed_at: null,
    updated_at: new Date().toISOString(),
  };

  // Handle enrollment fee if applicable
  if (enrollmentFeeAmountCents > 0) {
    // Platform fee applies to dues only — never to the enrollment fee. The
    // Stripe gross-up flag was frozen into the SetupIntent so the member is
    // charged exactly what the setup page quoted; older intents follow the
    // org's current setting (same as the setup page).
    const enrollmentFees = calculateFees(
      enrollmentFeeAmountCents,
      0,
      enrollmentPassesFeesFromMetadata(metadata, {
        passFeesToMember: org?.pass_fees_to_member,
        passFeesOnEnrollment: org?.pass_fees_on_enrollment,
      })
    );

    try {
      const piParams: Stripe.PaymentIntentCreateParams = {
        amount: enrollmentFees.chargeAmountCents,
        currency: "usd",
        customer: customerId,
        payment_method: paymentMethodId,
        off_session: true,
        confirm: true,
        description: `${planName || "Membership"} Enrollment Fee`,
        ...(customerEmail && { receipt_email: customerEmail }),
        metadata: {
          membership_id: membershipId,
          member_id: memberId,
          organization_id: organizationId,
          type: "enrollment_fee",
        },
      };

      // Add Connect params
      if (connectEnabled) {
        piParams.application_fee_amount = enrollmentFees.applicationFeeCents;
        piParams.transfer_data = { destination: connectId! };
      }

      const enrollmentPI = await stripe.paymentIntents.create(piParams);
      console.log(`[Webhook] Created enrollment fee PaymentIntent ${enrollmentPI.id} (${enrollmentPI.status})`);

      if (enrollmentPI.status === "succeeded") {
        membershipUpdate.enrollment_fee_status = "paid";

        // Create enrollment fee payment record
        if (memberId) {
          await supabase.from("payments").insert({
            organization_id: organizationId,
            membership_id: membershipId,
            member_id: memberId,
            type: "enrollment_fee",
            method: "stripe",
            status: "completed",
            amount: enrollmentFeeAmountCents / 100,
            stripe_fee: enrollmentFees.breakdown.stripeFee,
            platform_fee: enrollmentFees.breakdown.platformFee,
            total_charged: enrollmentFees.breakdown.chargeAmount,
            net_amount: enrollmentFees.netAmountCents / 100,
            months_credited: 0,
            stripe_payment_intent_id: enrollmentPI.id,
            stripe_payment_method_type: pm.type,
            notes: "Enrollment fee collected via SetupIntent flow",
            paid_at: new Date().toISOString(),
          });
          console.log(`[Webhook] Created enrollment fee payment record for membership ${membershipId}`);

          // Send enrollment fee receipt email
          try {
            const { data: member } = await supabase
              .from("members")
              .select("first_name, middle_name, last_name, email, preferred_language")
              .eq("id", memberId)
              .single();

            const pmType = pm.type === "us_bank_account" ? "Bank Account" : "Credit Card";
            const receiptData = {
              memberId,
              organizationId,
              amount: `$${(enrollmentFees.breakdown.chargeAmount).toFixed(2)}`,
              paymentDate: new Date().toLocaleDateString("en-US", {
                year: "numeric", month: "long", day: "numeric",
              }),
              paymentMethod: pmType,
              periodLabel: "Enrollment Fee",
            };

            if (member && member.email) {
              await sendPaymentReceiptEmail({
                ...receiptData,
                to: member.email,
                memberName: `${member.first_name} ${member.middle_name ? `${member.middle_name} ` : ''}${member.last_name}`,
                language: (member.preferred_language as "en" | "fa") || "en",
              });
              console.log(`[Webhook] Sent enrollment fee receipt email to ${member.email}`);
            } else if (payerMemberId) {
              // Fallback: send receipt to payer when beneficiary has no email
              const { data: payer } = await supabase
                .from("members")
                .select("first_name, middle_name, last_name, email, preferred_language")
                .eq("id", payerMemberId)
                .single();
              if (payer?.email) {
                const beneficiaryName = member ? `${member.first_name} ${member.middle_name ? `${member.middle_name} ` : ''}${member.last_name}` : "member";
                await sendPaymentReceiptEmail({
                  ...receiptData,
                  to: payer.email,
                  memberName: `${payer.first_name} ${payer.middle_name ? `${payer.middle_name} ` : ''}${payer.last_name}`,
                  language: (payer.preferred_language as "en" | "fa") || "en",
                  payingForName: beneficiaryName,
                });
                console.log(`[Webhook] Sent enrollment fee receipt email to payer ${payer.email}`);
              }
            }
          } catch (emailErr) {
            console.error("[Webhook] Failed to send enrollment fee receipt:", emailErr);
          }
        }
      }
    } catch (err) {
      // Log but don't fail — subscription is more important
      console.error("[Webhook] Failed to charge enrollment fee:", err);
    }
  }

  // Update membership
  const { error: updateError } = await supabase
    .from("memberships")
    .update(membershipUpdate)
    .eq("id", membershipId);

  if (updateError) {
    console.error("[Webhook] Failed to update membership:", updateError);
    throw updateError;
  }

  console.log(`[Webhook] Membership ${membershipId} updated with subscription ${subscription.id}`);

  // Handle the first invoice payment for ACH/bank payments.
  // For card payments: invoice.paid webhook handles settlement (it can find the
  // membership via subscription_details.metadata even before stripe_subscription_id
  // is written to the DB). We do NOT settle paid invoices here to avoid a race
  // condition where both handlers create duplicate payment records.
  // For ACH payments: the invoice is "open" (bank debit in transit), so we create
  // a pending payment record. invoice.paid will settle it when the ACH clears.
  if (isTrialing) {
    console.log(`[Webhook] Subscription is trialing — skipping first invoice handling for membership ${membershipId}`);
  } else try {
    const invoices = await stripe.invoices.list({
      subscription: subscription.id,
      limit: 1,
    });
    const firstInvoice = invoices.data[0] as InvoiceWithSubscription | undefined;

    if (firstInvoice && firstInvoice.status === "paid" && firstInvoice.amount_paid > 0) {
      // Card payment: invoice.paid webhook will handle creating and settling the
      // payment record. Do nothing here to avoid duplicate payment race condition.
      console.log(`[Webhook] First invoice ${firstInvoice.id} already paid — invoice.paid webhook will handle settlement for membership ${membershipId}`);
    } else if (firstInvoice && firstInvoice.status === "open" && firstInvoice.amount_due > 0) {
      // ACH: Invoice is open (bank debit in transit). Create a pending payment record
      // so it shows in payment history. invoice.paid will settle it when ACH clears.
      let piId = extractInvoicePaymentIntentId(firstInvoice);

      // PI may not be on the webhook payload yet for ACH — re-fetch the invoice with
      // payments expanded so the new-shape field is populated.
      if (!piId) {
        try {
          const freshInvoice = (await stripe.invoices.retrieve(firstInvoice.id, {
            expand: ["payments"],
          })) as InvoiceWithSubscription;
          piId = extractInvoicePaymentIntentId(freshInvoice);
          if (piId) {
            console.log(`[Webhook] PI not on webhook payload, fetched from invoice: ${piId}`);
          }
        } catch (fetchErr) {
          console.error("[Webhook] Failed to re-fetch invoice for PI:", fetchErr);
        }
      }

      const { data: existingPending } = await supabase
        .from("payments")
        .select("id")
        .eq("membership_id", membershipId)
        .eq("type", "dues")
        .in("status", ["pending", "processing", "completed"])
        .maybeSingle();

      if (!existingPending) {
        const { data: orgForTz } = await supabase
          .from("organizations")
          .select("timezone")
          .eq("id", organizationId)
          .single();
        const orgTimezone = orgForTz?.timezone || "America/Los_Angeles";
        const today = getTodayInOrgTimezone(orgTimezone);

        let monthsCredited = 1;
        switch (freq) {
          case "biannual": monthsCredited = 6; break;
          case "annual": monthsCredited = 12; break;
        }

        const invoiceMetadata = await generateAdHocInvoiceMetadata(
          organizationId, today, monthsCredited, orgTimezone, supabase
        );

        const invoiceAmountCents = firstInvoice.amount_due;
        const baseAmountCents = reverseCalculateBaseAmount(invoiceAmountCents, platformFeeDollars, passFeesToMember);
        const invoiceFees = calculateFees(baseAmountCents, platformFeeDollars, passFeesToMember);

        const { data: pendingPayment, error: pendingError } = await supabase
          .from("payments")
          .insert({
            organization_id: organizationId,
            membership_id: membershipId,
            member_id: memberId,
            type: "dues",
            method: "stripe",
            status: "processing",
            amount: baseAmountCents / 100,
            stripe_fee: invoiceFees.breakdown.stripeFee,
            platform_fee: invoiceFees.breakdown.platformFee,
            total_charged: invoiceFees.breakdown.chargeAmount,
            net_amount: invoiceFees.netAmountCents / 100,
            months_credited: monthsCredited,
            invoice_number: invoiceMetadata.invoiceNumber,
            due_date: invoiceMetadata.dueDate,
            period_start: invoiceMetadata.periodStart,
            period_end: invoiceMetadata.periodEnd,
            period_label: invoiceMetadata.periodLabel,
            stripe_payment_intent_id: piId,
            stripe_payment_method_type: pm.type,
            notes: `First subscription payment - Invoice ${firstInvoice.number || firstInvoice.id} (ACH processing)`,
          })
          .select()
          .single();

        if (pendingError || !pendingPayment) {
          console.error("[Webhook] Failed to create pending ACH payment record:", pendingError);
        } else {
          console.log(`[Webhook] Created pending payment ${pendingPayment.id} for ACH in transit (invoice ${firstInvoice.id})`);
        }
      } else {
        console.log(`[Webhook] Payment already exists for first invoice (${existingPending.id}), skipping`);
      }
    }
  } catch (err) {
    // Log but don't fail the webhook — subscription and enrollment fee are more important
    console.error("[Webhook] Failed to settle first invoice:", err);
  }

  // ACH FIX: For bank account payments, the first invoice won't be "paid" yet (ACH takes
  // 3-5 business days). The member has completed onboarding (agreement signed + subscription
  // active) so transition pending → current now. settlePayment() will credit months later
  // when invoice.paid fires after the ACH clears.
  try {
    const { data: currentMembership } = await supabase
      .from("memberships")
      .select("status, agreement_signed_at, billing_anniversary_day")
      .eq("id", membershipId)
      .single();

    if (
      currentMembership?.status === "pending" &&
      currentMembership.agreement_signed_at
    ) {
      const { data: orgForTz } = await supabase
        .from("organizations")
        .select("timezone")
        .eq("id", organizationId)
        .single();
      const tz = orgForTz?.timezone || "America/Los_Angeles";
      const todayStr = getTodayInOrgTimezone(tz);

      const billingDay = currentMembership.billing_anniversary_day
        || Math.min(parseDateInOrgTimezone(todayStr, tz).getDate(), 28);

      // Don't set next_payment_due here — settlePayment() will advance it
      // when the ACH payment clears via invoice.paid. Setting it here caused
      // a double-advance (off by 1 billing cycle).
      const { error: transitionError } = await supabase
        .from("memberships")
        .update({
          status: "current",
          join_date: todayStr,
          billing_anniversary_day: billingDay,
          updated_at: new Date().toISOString(),
        })
        .eq("id", membershipId);

      if (!transitionError) {
        console.log(`[Webhook] Transitioned membership ${membershipId} from pending → current (subscription active, agreement signed)`);
      } else {
        console.error("[Webhook] Failed to transition membership to current:", transitionError);
      }
    }
  } catch (err) {
    console.error("[Webhook] Failed to check/transition pending membership:", err);
  }

  // Mark onboarding invite as completed
  if (existingInvite) {
    try {
      await OnboardingInvitesService.recordFullPayment(existingInvite.id, supabase);
      console.log(`[Webhook] Marked onboarding invite ${existingInvite.id} as completed`);
    } catch (err) {
      console.error("[Webhook] Failed to update onboarding invite:", err);
    }
  }
}

/**
 * After a card is saved through one of our setup links: start auto-pay for
 * every membership still waiting on that card holder as its sponsor.
 *
 * An admin can assign a payer who has no card yet. The payer is then emailed
 * one setup link per member they pay for, plus their own. Whichever link they
 * use, the card is theirs, so every membership awaiting it starts on that one
 * card entry. Before this, a payer who saved a card for their own dues left
 * the members they sponsor at "awaiting sponsor" until an admin noticed.
 *
 * The card-setup page lists these members and amounts before the card is saved.
 *
 * Throws when a membership could not be started for a reason a retry can fix,
 * so Stripe redelivers the event; memberships that did start are skipped then.
 */
async function startSponsoredForCardHolder(
  setupIntent: Stripe.SetupIntent,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  if (!stripe) return;

  const metadata = setupIntent.metadata;
  if (!metadata?.membership_id || !metadata?.organization_id) return;

  // A link issued to a sponsor names them as the payer; anyone else is saving
  // a card for their own membership.
  const cardHolderMemberId = metadata.payer_member_id || metadata.member_id;
  const customerId = typeof setupIntent.customer === "string" ? setupIntent.customer : setupIntent.customer?.id;
  const paymentMethodId =
    typeof setupIntent.payment_method === "string" ? setupIntent.payment_method : setupIntent.payment_method?.id;
  if (!cardHolderMemberId || !customerId || !paymentMethodId) return;

  let paymentMethodDetails: PaymentMethodDetails | null = null;
  try {
    paymentMethodDetails = describePaymentMethod(await stripe.paymentMethods.retrieve(paymentMethodId));
  } catch (err) {
    // Display only; the subscription is created from the payment method id.
    console.error("[Webhook] Could not read the saved card for display:", err);
  }

  const outcome = await startAwaitingSponsoredAutoPay({
    organizationId: metadata.organization_id,
    payerMemberId: cardHolderMemberId,
    customerId,
    paymentMethodId,
    paymentMethodDetails,
    excludeMembershipId: metadata.membership_id,
    client: supabase,
  });

  if (outcome.started.length > 0) {
    console.log(
      `[Webhook] Card saved by member ${cardHolderMemberId}: started auto-pay for ${outcome.started.length} sponsored membership(s)`
    );
  }
  if (outcome.failed.length === 0) return;

  const describe = (list: typeof outcome.failed) => list.map((f) => `${f.membershipId} (${f.error})`).join("; ");
  // "precondition" will fail the same way every time; the admin starts those
  // by hand from the member page. Anything else is worth another delivery:
  // a membership that already started is skipped, one Stripe finished but the
  // site did not save is linked, so a retry cannot charge twice.
  const permanent = outcome.failed.filter((f) => f.stage === "precondition");
  const retryable = outcome.failed.filter((f) => f.stage !== "precondition");
  if (permanent.length > 0) {
    console.error(`[Webhook] Sponsored auto-pay not started, needs an admin: ${describe(permanent)}`);
  }
  if (retryable.length > 0) {
    throw new Error(
      `Could not start auto-pay for ${retryable.length} sponsored membership(s): ${describe(retryable)}`
    );
  }
}

/**
 * Handle payment_intent.succeeded
 * For one-off charges not tied to subscriptions/invoices
 */
async function handlePaymentIntentSucceeded(
  paymentIntent: Stripe.PaymentIntent,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  const metadata = paymentIntent.metadata;

  // Skip if no membership context (could be unrelated Stripe charge)
  if (!metadata?.membership_id) {
    console.log("[Webhook] payment_intent.succeeded - no membership_id in metadata, skipping");
    return;
  }

  // Check if there's a pending payment for this intent
  const { data: existingPayment } = await supabase
    .from("payments")
    .select("id, status")
    .eq("stripe_payment_intent_id", paymentIntent.id)
    .maybeSingle();

  if (existingPayment) {
    if (existingPayment.status === "completed") {
      console.log(`[Webhook] Payment ${existingPayment.id} already completed for intent ${paymentIntent.id}`);
      return;
    }

    if (existingPayment.status === "pending") {
      // Settle the existing payment
      console.log(`[Webhook] Settling existing payment ${existingPayment.id} for intent ${paymentIntent.id}`);

      const result = await settlePayment({
        paymentId: existingPayment.id,
        method: "stripe",
        paidAt: new Date().toISOString(),
        stripePaymentIntentId: paymentIntent.id,
        supabase,
      });

      if (!result.success) {
        console.error("[Webhook] Failed to settle payment:", result.error);
        throw new Error(result.error || "Settlement failed");
      }

      console.log(`[Webhook] Payment settled: ${existingPayment.id}`);
      return;
    }
  }

  // No existing payment - this might be from a different flow
  // Log but don't create a new payment (avoid orphaned records)
  console.log(`[Webhook] payment_intent.succeeded with no matching payment record, intent: ${paymentIntent.id}`);
}

/**
 * Handle payment_intent.payment_failed
 * For one-off charge failures
 */
async function handlePaymentIntentFailed(
  paymentIntent: Stripe.PaymentIntent,
  supabase: ReturnType<typeof createServiceRoleClient>
) {
  const metadata = paymentIntent.metadata;

  if (!metadata?.membership_id) {
    console.log("[Webhook] payment_intent.payment_failed - no membership_id in metadata, skipping");
    return;
  }

  // Check if there's a pending payment for this intent
  const { data: existingPayment } = await supabase
    .from("payments")
    .select("id, status, notes")
    .eq("stripe_payment_intent_id", paymentIntent.id)
    .maybeSingle();

  if (existingPayment && existingPayment.status === "pending") {
    // Mark as failed
    const errorMessage = paymentIntent.last_payment_error?.message || "Payment failed";

    await supabase
      .from("payments")
      .update({
        status: "failed",
        notes: existingPayment.notes
          ? `${existingPayment.notes}\nFailed: ${errorMessage}`
          : `Failed: ${errorMessage}`,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existingPayment.id);

    console.log(`[Webhook] Marked payment ${existingPayment.id} as failed`);
  }
}
