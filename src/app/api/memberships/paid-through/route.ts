import { NextResponse } from "next/server";

import { MembershipsService } from "@/lib/database/memberships";
import { OrganizationsService } from "@/lib/database/organizations";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import { setSubscriptionNextChargeDate } from "@/lib/stripe";
import { getTodayInOrgTimezone } from "@/lib/billing/invoice-generator";
import { dueDateToStripeTimestamp } from "@/lib/billing/next-due-date";
import { planPaidThrough } from "@/lib/billing/paid-through";

interface PaidThroughBody {
  membershipId: string;
  /** Last day the member's dues cover, "YYYY-MM-DD". */
  paidThrough: string;
}

/**
 * POST /api/memberships/paid-through
 *
 * Set the date a member's dues are paid through. The ledger's next due date
 * and billing day move to the day after, and so does the Stripe subscription's
 * next charge if the member is on auto-pay.
 *
 * Months credited toward eligibility are not touched: this corrects WHEN the
 * next dues are owed, not how many months have been paid.
 *
 * Stripe moves first. If it refuses, nothing is saved, so the ledger never
 * shows a date Stripe is not going to charge on.
 */
export async function POST(req: Request) {
  try {
    const organizationId = await getOrganizationId();

    const { membershipId, paidThrough }: PaidThroughBody = await req.json();
    if (!membershipId || !paidThrough) {
      return NextResponse.json({ error: "membershipId and paidThrough are required" }, { status: 400 });
    }

    const membership = await MembershipsService.getById(membershipId);
    if (!membership || membership.organizationId !== organizationId) {
      return NextResponse.json({ error: "Membership not found" }, { status: 404 });
    }

    if (membership.status === "cancelled") {
      return NextResponse.json({ error: "This membership is cancelled." }, { status: 400 });
    }

    const subscriptionStatus = membership.subscriptionStatus;
    if (membership.stripeSubscriptionId && subscriptionStatus === "past_due") {
      return NextResponse.json(
        { error: "The last automatic charge failed and Stripe is still retrying it. Resolve that first." },
        { status: 409 }
      );
    }
    if (membership.stripeSubscriptionId && subscriptionStatus === "paused") {
      return NextResponse.json(
        { error: "Auto-pay is paused. Resume it first, then set the date." },
        { status: 409 }
      );
    }
    const hasLiveSubscription =
      !!membership.stripeSubscriptionId &&
      (subscriptionStatus === "active" || subscriptionStatus === "trialing");

    const org = await OrganizationsService.getById(organizationId);
    const today = getTodayInOrgTimezone(org?.timezone || "America/Los_Angeles");

    const plan = planPaidThrough({ paidThrough, today, hasLiveSubscription });
    if (!plan.ok) {
      return NextResponse.json({ error: plan.error }, { status: 400 });
    }

    const previousNextPaymentDue = membership.nextPaymentDue || null;

    if (hasLiveSubscription) {
      try {
        await setSubscriptionNextChargeDate(
          membership.stripeSubscriptionId!,
          dueDateToStripeTimestamp(plan.nextPaymentDue)
        );
      } catch (error) {
        console.error("[PaidThrough] Stripe refused the new charge date:", error);
        const detail = error instanceof Error ? error.message : "Unknown error";
        return NextResponse.json(
          { error: `Stripe would not move the charge date, so nothing was changed. (${detail})` },
          { status: 502 }
        );
      }
    }

    try {
      await MembershipsService.update({
        id: membershipId,
        nextPaymentDue: plan.nextPaymentDue,
        billingAnniversaryDay: plan.billingDay,
        // Stripe reports the same thing by webhook a moment later.
        ...(hasLiveSubscription && { subscriptionStatus: "trialing" as const }),
      });
    } catch (error) {
      // Stripe has already moved. Say so plainly: the two now disagree until this is retried.
      console.error("[PaidThrough] Stripe moved but the ledger update failed:", {
        membershipId,
        nextPaymentDue: plan.nextPaymentDue,
        error,
      });
      return NextResponse.json(
        {
          error: hasLiveSubscription
            ? `The card will now be charged on ${plan.nextPaymentDue}, but saving the date here failed. Try again with the same date.`
            : "Could not save the date. Try again.",
        },
        { status: 500 }
      );
    }

    console.log(
      `[PaidThrough] membership ${membershipId}: next due ${previousNextPaymentDue} -> ${plan.nextPaymentDue}` +
        (hasLiveSubscription ? " (Stripe subscription moved)" : "")
    );

    return NextResponse.json({
      success: true,
      previousNextPaymentDue,
      nextPaymentDue: plan.nextPaymentDue,
      billingDay: plan.billingDay,
      stripeUpdated: hasLiveSubscription,
    });
  } catch (error) {
    console.error("Error setting paid-through date:", error);
    const message = error instanceof Error ? error.message : "Failed to set paid-through date";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
