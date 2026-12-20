/**
 * What approving a sponsor's request will do to the sponsor's money.
 *
 * One function decides it, and both callers use it: the admin's review sheet
 * (to show "on approval ..." before the button is pressed) and the approval
 * itself. So what the admin reads is what happens.
 *
 * No database or Stripe calls. Server-side only, because it reuses the
 * past-dues quote that the payment link itself is built from.
 *
 * Two ways a sponsored membership starts:
 *
 *   card_on_file   The sponsor already pays their own dues by card, and the
 *                  new member owes nothing but regular dues. The subscription
 *                  starts on that card at approval: charged right away, or on
 *                  the day after "paid through" when that is in the future.
 *
 *   payment_link   Everything else: the sponsor has no card, or an enrollment
 *                  fee or past dues are owed. The sponsor is emailed a link
 *                  that shows the total, and nothing is charged until they
 *                  use it. A fee or a back balance is never pulled from a
 *                  saved card without the sponsor seeing the amount first.
 */

import { calculateFees, enrollmentPassesFees } from "@/lib/stripe";
import { quoteArrears, type ArrearsQuote } from "@/lib/billing/setup-link";
import { quoteSponsoredStart } from "@/lib/billing/sponsored-autopay-plan";
import { planPaidThrough } from "@/lib/billing/paid-through";
import { sponsorBlocker } from "@/lib/sponsorship/request-rules";
import type { BillingFrequency, Membership, Organization, Plan } from "@/lib/types";

export type SponsoredApprovalRoute = "card_on_file" | "payment_link";

export interface SponsoredApprovalPlanOk {
  ok: true;
  route: SponsoredApprovalRoute;
  /** Why a link is sent instead of using a saved card. Null on the card route. */
  linkReason: "no_card" | "enrollment_fee" | "past_dues" | null;
  /** Written to the new membership. Null when no paid-through date was given. */
  nextPaymentDue: string | null;
  billingDay: number | null;
  billingFrequency: BillingFrequency;
  /** Regular dues per billing period as the sponsor is charged, fees included. */
  duesChargeCents: number;
  /**
   * "YYYY-MM-DD" of the first regular charge when it waits for a future date.
   * Null means right away: at approval on the card route, or when the sponsor
   * uses the link.
   */
  firstChargeOn: string | null;
  /** 0 when the fee is waived or already paid. Fees included. */
  enrollmentFeeChargeCents: number;
  arrears: ArrearsQuote;
  /** What the sponsor pays up front: fee + past dues + first dues unless deferred. */
  dueNowCents: number;
}

export type SponsoredApprovalPlan = SponsoredApprovalPlanOk | { ok: false; error: string };

export interface SponsoredApprovalPlanInput {
  plan: Pick<Plan, "pricing" | "enrollmentFee">;
  org: Pick<Organization, "platformFees" | "platformFeeDiscounts" | "passFeesToMember" | "timezone"> &
    Partial<Pick<Organization, "passFeesOnEnrollment">>;
  billingFrequency: BillingFrequency;
  relationship: Membership["payerRelationship"];
  /** "YYYY-MM-DD" the masjid's records show dues are paid through, or null for someone who has never paid. */
  paidThrough: string | null;
  enrollmentFeeStatus: "unpaid" | "paid" | "waived";
  sponsor: {
    memberId: string;
    /** Has a saved card that Stripe can charge today. */
    hasCard: boolean;
    hasEmail: boolean;
    membership: { status: string; payerMemberId: string | null } | null;
  };
  /** Today in the organization's timezone, "YYYY-MM-DD". */
  today: string;
  nowSeconds: number;
}

export function planSponsoredApproval(input: SponsoredApprovalPlanInput): SponsoredApprovalPlan {
  const { plan, org, billingFrequency, sponsor, today } = input;

  const blocked = sponsorBlocker(sponsor.membership);
  if (blocked) return { ok: false, error: sponsorBlockerForAdmin(blocked, sponsor.membership) };

  let nextPaymentDue: string | null = null;
  let billingDay: number | null = null;
  if (input.paidThrough) {
    const paid = planPaidThrough({ paidThrough: input.paidThrough, today, hasLiveSubscription: false });
    if (!paid.ok) return { ok: false, error: paid.error };
    nextPaymentDue = paid.nextPaymentDue;
    billingDay = paid.billingDay;
  }

  const membership = {
    billingFrequency,
    nextPaymentDue,
    payerMemberId: sponsor.memberId,
    payerRelationship: input.relationship,
  };

  const start = quoteSponsoredStart({
    membership,
    payerMemberId: sponsor.memberId,
    payerRelationship: input.relationship,
    plan,
    org,
    nowSeconds: input.nowSeconds,
  });
  if (start.duesAmountCents <= 0) {
    return { ok: false, error: "This plan has no price for that billing frequency." };
  }

  const enrollmentFeeCents =
    input.enrollmentFeeStatus === "unpaid" ? Math.round((plan.enrollmentFee || 0) * 100) : 0;
  const enrollmentFeeChargeCents =
    enrollmentFeeCents > 0
      ? calculateFees(enrollmentFeeCents, 0, enrollmentPassesFees(org)).chargeAmountCents
      : 0;

  const arrears = quoteArrears({ membership, plan, org, today });

  const linkReason: SponsoredApprovalPlanOk["linkReason"] =
    enrollmentFeeCents > 0
      ? "enrollment_fee"
      : arrears.arrearsMonths > 0
        ? "past_dues"
        : !sponsor.hasCard
          ? "no_card"
          : null;
  const route: SponsoredApprovalRoute = linkReason ? "payment_link" : "card_on_file";

  if (route === "payment_link" && !sponsor.hasEmail) {
    return {
      ok: false,
      error: "The sponsor has no email address, so a payment link cannot be sent. Add an email to the sponsor first.",
    };
  }

  // The card route defers by the subscription's rule (48 hours' notice). The
  // link defers whenever the due date is still ahead, same as every other link.
  const firstChargeOn =
    route === "card_on_file"
      ? start.firstChargeOn
      : // Exactly the link's own test (setup-link.ts): the due date, read as UTC midnight, is still ahead.
        nextPaymentDue && new Date(nextPaymentDue).getTime() > input.nowSeconds * 1000
        ? nextPaymentDue
        : null;

  const dueNowCents =
    enrollmentFeeChargeCents + arrears.chargeAmountCents + (firstChargeOn ? 0 : start.chargeAmountCents);

  return {
    ok: true,
    route,
    linkReason,
    nextPaymentDue,
    billingDay,
    billingFrequency,
    duesChargeCents: start.chargeAmountCents,
    firstChargeOn,
    enrollmentFeeChargeCents,
    arrears,
    dueNowCents,
  };
}

/** The sponsor-facing wording says "your membership"; the admin needs it in the third person. */
function sponsorBlockerForAdmin(
  _memberFacing: string,
  membership: SponsoredApprovalPlanInput["sponsor"]["membership"]
): string {
  if (!membership) return "The sponsor has no membership on file.";
  if (membership.status === "cancelled") return "The sponsor's own membership is cancelled.";
  return "The sponsor's own membership is paid by someone else, so they cannot sponsor another member.";
}
