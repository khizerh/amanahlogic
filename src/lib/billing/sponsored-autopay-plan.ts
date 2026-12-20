/**
 * Rules for starting auto-pay on a sponsor's card for a member they pay for.
 *
 * A membership is "awaiting its sponsor's card" when an admin has assigned a
 * payer but no subscription has ever been created for it: the payer had no card
 * on the day they were assigned, so all they got was a setup link per member.
 * The moment that payer has a card (saved through ANY of their links), every
 * membership still waiting on them should start, not only the one whose link
 * they happened to open.
 *
 * Pure module: no database or Stripe calls, so the card-setup page, the
 * webhook and the admin route all quote and decide the same way.
 */

import { calculateFees } from "@/lib/stripe";
import { resolvePlatformFee } from "@/lib/billing/platform-fee";
import { dueDateToStripeTimestamp } from "@/lib/billing/next-due-date";
import type { BillingFrequency, Membership, Organization, Plan } from "@/lib/types";

/** Stripe will not defer a first charge by less than this; the rest of the code uses 48 hours too. */
const MIN_TRIAL_SECONDS = 48 * 3600;

export type AwaitingSponsorFields = Pick<
  Membership,
  | "payerMemberId"
  | "stripeSubscriptionId"
  | "autoPayEnabled"
  | "subscriptionStatus"
  | "status"
  | "enrollmentFeeStatus"
>;

/**
 * Why a sponsored membership is not started automatically, or null when it is
 * ready to start on the payer's card.
 */
export function sponsorStartBlocker(membership: AwaitingSponsorFields, payerMemberId: string): string | null {
  if (membership.payerMemberId !== payerMemberId) return "not paid for by this member";
  if (membership.status === "cancelled") return "membership is cancelled";
  if (membership.stripeSubscriptionId || membership.autoPayEnabled) return "auto-pay is already on";
  // A subscription that existed and ended (cancelled by Stripe after failed
  // payments, or by hand) is not "awaiting first setup". Restarting it is the
  // admin's or the member's explicit call, with past dues looked at first.
  if (membership.subscriptionStatus) return "a previous subscription ended; restart it by hand";
  // The sponsor's own link for this member includes the enrollment fee. Starting
  // dues silently here would leave that fee uncollected.
  if (membership.enrollmentFeeStatus === "unpaid") return "enrollment fee is unpaid; use this member's own payment link";
  return null;
}

export function isAwaitingSponsorCard(membership: AwaitingSponsorFields, payerMemberId: string): boolean {
  return sponsorStartBlocker(membership, payerMemberId) === null;
}

export interface SponsoredStartQuote {
  billingFrequency: BillingFrequency;
  duesAmountCents: number;
  platformFeeDollars: number;
  /** What the sponsor's card is charged each cycle, fees included. */
  chargeAmountCents: number;
  /** Unix seconds the first charge is deferred to, or undefined to charge now. */
  trialEnd: number | undefined;
  /** "YYYY-MM-DD" of the first charge when deferred; null means it is charged right away. */
  firstChargeOn: string | null;
}

/**
 * Price and timing of the subscription that would be created for a sponsored
 * membership. A member who is paid through a future date keeps that date as
 * their first charge; anyone else is charged one period right away.
 */
export function quoteSponsoredStart(input: {
  membership: Pick<Membership, "billingFrequency" | "nextPaymentDue">;
  payerMemberId: string;
  /** Who the member is to the payer; drives the platform-fee discount. */
  payerRelationship: string | null | undefined;
  plan: Pick<Plan, "pricing">;
  org: Pick<Organization, "platformFees" | "platformFeeDiscounts" | "passFeesToMember">;
  nowSeconds: number;
}): SponsoredStartQuote {
  const billingFrequency = (input.membership.billingFrequency || "monthly") as BillingFrequency;
  const price = input.plan.pricing?.[billingFrequency] ?? 0;
  const duesAmountCents = Math.round(price * 100);

  const platformFeeDollars = resolvePlatformFee(
    {
      platformFees: input.org.platformFees,
      platformFeeDiscounts: input.org.platformFeeDiscounts,
      payerMemberId: input.payerMemberId,
      payerRelationship: input.payerRelationship ?? null,
    },
    billingFrequency
  );
  const fees = calculateFees(duesAmountCents, platformFeeDollars, input.org.passFeesToMember || false);

  let trialEnd: number | undefined;
  let firstChargeOn: string | null = null;
  const due = input.membership.nextPaymentDue ? input.membership.nextPaymentDue.slice(0, 10) : null;
  if (due) {
    const dueTs = dueDateToStripeTimestamp(due);
    if (dueTs > input.nowSeconds + MIN_TRIAL_SECONDS) {
      trialEnd = dueTs;
      firstChargeOn = due;
    }
  }

  return {
    billingFrequency,
    duesAmountCents,
    platformFeeDollars,
    chargeAmountCents: fees.chargeAmountCents,
    trialEnd,
    firstChargeOn,
  };
}
