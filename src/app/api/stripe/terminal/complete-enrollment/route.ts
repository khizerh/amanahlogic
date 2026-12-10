import { NextResponse } from "next/server";

import { MembershipsService } from "@/lib/database/memberships";
import { MembersService } from "@/lib/database/members";
import { PlansService } from "@/lib/database/plans";
import { OrganizationsService } from "@/lib/database/organizations";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import {
  isStripeConfigured,
  getOrCreateStripeCustomer,
  createMembershipSubscription,
  retireMembershipSubscriptions,
  calculateFees,
  stripe,
  enrollmentPassesFeesFromMetadata,
} from "@/lib/stripe";
import { resolvePlatformFee } from "@/lib/billing/platform-fee";
import { getReusablePaymentMethod } from "@/lib/stripe/terminal";
import { settlePayment } from "@/lib/billing/engine";
import { planReaderSubscriptionStart, dueDateToStripeTimestamp } from "@/lib/billing/next-due-date";
import {
  generateAdHocInvoiceMetadata,
  getTodayInOrgTimezone,
} from "@/lib/billing/invoice-generator";
import { createServiceRoleClient } from "@/lib/supabase/server";
import type { BillingFrequency, PlatformFees } from "@/lib/types";

interface CompleteEnrollmentBody {
  paymentIntentId: string;
  membershipId: string;
  memberId: string;
}

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

type Claim =
  | { state: "claimed"; paymentId: string }
  | { state: "completed" }
  | { state: "in_progress" };

/**
 * How long an unfinished claim blocks a retry. A request that is still running
 * finishes in seconds; one that has been silent this long died mid-flight.
 */
const STALE_CLAIM_MS = 2 * 60 * 1000;

/**
 * Claim a Terminal charge so it is fulfilled exactly once.
 *
 * The dues row for the charge doubles as the claim: it is inserted as
 * "processing" before any Stripe write, and the unique index
 * payments_terminal_dues_pi_key lets only one request insert it. Everyone else
 * finds the row and is told whether the work is done or still running.
 *
 * "processing" (not "pending") on purpose: the payment_intent.succeeded
 * webhook settles pending rows it finds for an intent, which would credit the
 * months before the subscription exists.
 */
async function claimTerminalCharge(
  supabase: ServiceClient,
  paymentIntentId: string,
  buildRow: () => Promise<Record<string, unknown>>
): Promise<Claim> {
  const findExisting = async () => {
    const { data } = await supabase
      .from("payments")
      .select("id, status")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .eq("type", "dues")
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    return data as { id: string; status: string } | null;
  };

  let existing = await findExisting();

  if (!existing) {
    const { data: inserted, error } = await supabase
      .from("payments")
      .insert(await buildRow())
      .select("id")
      .single();

    if (inserted) {
      return { state: "claimed", paymentId: (inserted as { id: string }).id };
    }

    // 23505: another request inserted the claim between our check and our insert.
    if (error?.code !== "23505") {
      throw new Error(`Failed to record the payment: ${error?.message || "unknown error"}`);
    }
    existing = await findExisting();
    if (!existing) {
      throw new Error("Failed to record the payment");
    }
  }

  if (existing.status !== "processing") {
    // completed (or refunded later): this charge has already been fulfilled.
    return { state: "completed" };
  }

  // An unfinished claim. Take it over only if it has gone quiet, and only once:
  // the update matches a single stale row, and touching it makes it fresh again.
  const cutoff = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
  const { data: takenOver } = await supabase
    .from("payments")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", existing.id)
    .eq("status", "processing")
    .lt("updated_at", cutoff)
    .select("id");

  if (Array.isArray(takenOver) && takenOver.length > 0) {
    return { state: "claimed", paymentId: existing.id };
  }
  return { state: "in_progress" };
}

/**
 * POST /api/stripe/terminal/complete-enrollment
 *
 * Called after a Terminal payment succeeds. The card has already been charged,
 * so this must run to completion exactly once per charge, however many times it
 * is called (the enroll page polls, and an admin can retry after a failure).
 *
 * 1. Claims the charge (see claimTerminalCharge)
 * 2. Clones the card_present payment method to a reusable card
 * 3. Creates/gets a Stripe customer
 * 4. Retires any subscription the membership already has
 * 5. Attaches the card and creates a subscription whose first charge lands on the
 *    ledger's next due date (the reader charge paid for the period before it)
 * 6. Links the membership to it
 * 7. Settles the payment, which credits the months
 */
export async function POST(req: Request) {
  // Set while this request owns an unsettled claim, so a failure can release it.
  let claimedPaymentId: string | null = null;
  let supabase: ServiceClient | null = null;

  try {
    const organizationId = await getOrganizationId();

    if (!isStripeConfigured() || !stripe) {
      return NextResponse.json({ error: "Stripe is not configured" }, { status: 503 });
    }

    const { paymentIntentId, membershipId, memberId }: CompleteEnrollmentBody =
      await req.json();

    if (!paymentIntentId || !membershipId || !memberId) {
      return NextResponse.json(
        { error: "paymentIntentId, membershipId, and memberId are required" },
        { status: 400 }
      );
    }

    // Load all needed data
    const [membership, member, org] = await Promise.all([
      MembershipsService.getById(membershipId),
      MembersService.getById(memberId),
      OrganizationsService.getById(organizationId),
    ]);

    if (!membership || membership.organizationId !== organizationId) {
      return NextResponse.json({ error: "Membership not found" }, { status: 404 });
    }
    if (!member) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }
    if (!org) {
      return NextResponse.json({ error: "Organization not found" }, { status: 404 });
    }

    const plan = await PlansService.getById(membership.planId);
    if (!plan) {
      return NextResponse.json({ error: "Plan not found" }, { status: 404 });
    }

    const billingFrequency = (membership.billingFrequency || "monthly") as BillingFrequency;
    const duesAmount = plan.pricing[billingFrequency] || plan.pricing.monthly;
    const duesAmountCents = Math.round(duesAmount * 100);
    const platformFeeDollars = resolvePlatformFee(
      {
        platformFees: org.platformFees as PlatformFees | null,
        platformFeeDiscounts: org.platformFeeDiscounts,
        payerMemberId: membership.payerMemberId,
        payerRelationship: membership.payerRelationship,
      },
      billingFrequency
    );

    // Retrieve the PaymentIntent to verify it succeeded
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (pi.status !== "succeeded") {
      return NextResponse.json(
        { error: `Payment not complete (status: ${pi.status})` },
        { status: 400 }
      );
    }

    // The charge must be the one taken for this membership (collect-payment stamps it).
    if (pi.metadata?.membership_id !== membershipId) {
      return NextResponse.json(
        { error: "This payment was taken for a different membership" },
        { status: 400 }
      );
    }

    // Parse metadata to determine if enrollment fee was included
    const includeEnrollmentFee = pi.metadata.include_enrollment_fee === "true";
    const enrollmentFeeCents = parseInt(pi.metadata.enrollment_fee_amount_cents || "0", 10);

    const orgTimezone = org.timezone || "America/Los_Angeles";
    const today = getTodayInOrgTimezone(orgTimezone);
    let monthsCredited: number;
    switch (billingFrequency) {
      case "monthly": monthsCredited = 1; break;
      case "biannual": monthsCredited = 6; break;
      case "annual": monthsCredited = 12; break;
      default: monthsCredited = 1;
    }

    // When the new subscription takes its first automatic charge. Worked out
    // from the ledger as it stands now, with the same function settlePayment
    // uses below, so the two agree on the date.
    const billingStart = planReaderSubscriptionStart({
      nextPaymentDue: membership.nextPaymentDue ?? null,
      billingAnniversaryDay: membership.billingAnniversaryDay ?? null,
      monthsCredited,
      today,
    });

    const duesFees = calculateFees(duesAmountCents, platformFeeDollars, org.passFeesToMember);
    const chargeId =
      typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id ?? null;

    // Step 1: Claim the charge before any Stripe write. Without this, two calls
    // for the same charge each create a subscription and each credit the months.
    const db = createServiceRoleClient();
    supabase = db;
    const claim = await claimTerminalCharge(db, paymentIntentId, async () => {
      const invoiceMetadata = await generateAdHocInvoiceMetadata(
        organizationId,
        today,
        monthsCredited,
        orgTimezone,
        db
      );
      return {
        organization_id: organizationId,
        membership_id: membershipId,
        member_id: memberId,
        type: "dues",
        method: "stripe",
        status: "processing",
        amount: duesAmount,
        stripe_fee: duesFees.breakdown.stripeFee,
        platform_fee: duesFees.breakdown.platformFee,
        total_charged: duesFees.breakdown.chargeAmount,
        net_amount: duesFees.netAmountCents / 100,
        months_credited: monthsCredited,
        invoice_number: invoiceMetadata.invoiceNumber,
        due_date: invoiceMetadata.dueDate,
        period_start: invoiceMetadata.periodStart,
        period_end: invoiceMetadata.periodEnd,
        period_label: invoiceMetadata.periodLabel,
        stripe_payment_intent_id: paymentIntentId,
        stripe_charge_id: chargeId,
        stripe_payment_method_type: "card_present",
        notes: "In-person payment via Terminal",
      };
    });

    if (claim.state === "completed") {
      // Already fulfilled by an earlier call. Report what that call produced.
      const current = (await MembershipsService.getById(membershipId)) ?? membership;
      return NextResponse.json({
        success: true,
        alreadyCompleted: true,
        subscriptionId: current.stripeSubscriptionId ?? null,
        subscriptionStatus: current.subscriptionStatus ?? null,
        paymentMethodLast4: current.paymentMethod?.last4 ?? "",
        paymentMethodBrand: current.paymentMethod?.brand ?? "",
        monthsCredited,
        membershipStatus: current.status,
        paidMonths: current.paidMonths,
        becameEligible: false,
      });
    }

    if (claim.state === "in_progress") {
      return NextResponse.json(
        {
          error:
            "This payment is already being completed. Give it a minute, then retry. The card will not be charged again.",
        },
        { status: 409 }
      );
    }

    claimedPaymentId = claim.paymentId;

    // Step 2: Get reusable payment method from the Terminal charge
    const { paymentMethodId, last4, brand } = await getReusablePaymentMethod(paymentIntentId);

    // Step 3: Get or create Stripe customer
    const memberName = `${member.firstName} ${member.middleName ? `${member.middleName} ` : ""}${member.lastName}`;
    const customerId = await getOrCreateStripeCustomer({
      memberId: member.id,
      membershipId: membership.id,
      email: member.email || undefined,
      name: memberName,
      organizationId,
    });

    // Step 4: Retire whatever subscription the membership already has (a card
    // that kept declining, a payer-funded one, or a half-finished earlier
    // attempt). The subscription created below replaces it. This runs before
    // the new card becomes the customer default: that change triggers past-due
    // recovery, which would pay the old subscription's open invoice on top of
    // the charge just taken at the reader.
    const retired = await retireMembershipSubscriptions({
      membershipId: membership.id,
      linkedSubscriptionId: membership.stripeSubscriptionId,
      customerIds: [membership.stripeCustomerId, customerId],
      reason: `Replaced by in-person Terminal payment ${paymentIntentId}`,
    });
    if (retired.length > 0) {
      console.log(
        `[Terminal] Retired ${retired.join(", ")} for membership ${membership.id} before creating its replacement`
      );
    }

    // Step 5: Attach the reusable payment method and set as default
    await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
    await stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: paymentMethodId },
    });

    // The reader charge paid for this period, so the subscription starts on a
    // trial that ends on the next charge date (see planReaderSubscriptionStart).
    const trialEnd = dueDateToStripeTimestamp(billingStart.firstChargeDate);

    // Ensure trial_end is at least 48 hours in the future (Stripe requirement)
    const minTrialEnd = Math.floor(Date.now() / 1000) + 48 * 3600;
    const effectiveTrialEnd = Math.max(trialEnd, minTrialEnd);

    // Step 6: Create subscription for recurring billing
    const connectId = org.stripeConnectId && org.stripeOnboarded ? org.stripeConnectId : undefined;
    const { subscription } = await createMembershipSubscription({
      customerId,
      paymentMethodId,
      membershipId: membership.id,
      memberId: member.id,
      organizationId,
      planName: plan.name,
      duesAmountCents,
      billingFrequency,
      passFeesToMember: org.passFeesToMember,
      platformFeeDollars,
      stripeConnectAccountId: connectId,
      stripeConnectOnboarded: org.stripeOnboarded,
      trialEnd: effectiveTrialEnd,
    });

    // Step 7: Point the membership at the new subscription and card
    await MembershipsService.update({
      id: membershipId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscription.id,
      subscriptionStatus: subscription.status === "trialing" ? "trialing" : "active",
      autoPayEnabled: true,
      paymentMethod: {
        type: "card",
        last4,
        brand,
      },
      ...(includeEnrollmentFee && { enrollmentFeeStatus: "paid" as const }),
      // First payment: the cycle starts on the day the card was tapped. Saved
      // before the payment is credited so the ledger computes its first due
      // date from it.
      ...(billingStart.billingDayBeforeSettle !== null && {
        billingAnniversaryDay: billingStart.billingDayBeforeSettle,
      }),
    });

    // Step 8: Enrollment fee payment record if applicable (once per charge)
    if (includeEnrollmentFee && enrollmentFeeCents > 0) {
      const { data: existingFee } = await db
        .from("payments")
        .select("id")
        .eq("stripe_payment_intent_id", paymentIntentId)
        .eq("type", "enrollment_fee")
        .limit(1)
        .maybeSingle();

      if (!existingFee) {
        // Platform fee applies to dues only — never to the enrollment fee. Use
        // the gross-up flag recorded at charge time (collect-payment) so the
        // payment row matches what the reader actually charged; older PIs
        // without the key fall back to the org setting.
        const passFeesOnEnrollment = enrollmentPassesFeesFromMetadata(pi.metadata, org);
        const enrollFees = calculateFees(enrollmentFeeCents, 0, passFeesOnEnrollment);

        const { error: feeError } = await db.from("payments").insert({
          organization_id: organizationId,
          membership_id: membershipId,
          member_id: memberId,
          type: "enrollment_fee",
          method: "stripe",
          status: "completed",
          amount: enrollmentFeeCents / 100,
          stripe_fee: enrollFees.breakdown.stripeFee,
          platform_fee: enrollFees.breakdown.platformFee,
          total_charged: enrollFees.breakdown.chargeAmount,
          net_amount: enrollFees.netAmountCents / 100,
          months_credited: 0,
          stripe_payment_intent_id: paymentIntentId,
          stripe_charge_id: chargeId,
          stripe_payment_method_type: "card_present",
          notes: "Enrollment fee collected in-person via Terminal",
          paid_at: new Date().toISOString(),
        });
        if (feeError) {
          throw new Error(`Failed to record the enrollment fee: ${feeError.message}`);
        }
      }
    }

    // Step 9: Settle the dues payment (credits months, updates next_payment_due).
    // Last on purpose: a completed dues row is what tells a repeat call that
    // everything above already happened.
    const settleResult = await settlePayment({
      paymentId: claim.paymentId,
      method: "stripe",
      paidAt: new Date().toISOString(),
      notes: "In-person payment via Terminal",
      stripePaymentIntentId: paymentIntentId,
      supabase: db,
    });
    if (!settleResult.success) {
      throw new Error(settleResult.error || "Failed to credit the payment");
    }
    claimedPaymentId = null;

    // A member who was overdue is billed from the day the card was tapped, so
    // later cycles follow that day. Cosmetic if it fails: the charge is
    // recorded and the subscription is live.
    if (billingStart.billingDayAfterSettle !== null) {
      try {
        await MembershipsService.update({
          id: membershipId,
          billingAnniversaryDay: billingStart.billingDayAfterSettle,
        });
      } catch (err) {
        console.error("Terminal enrollment completed but billing day was not updated:", err);
      }
    }

    return NextResponse.json({
      success: true,
      subscriptionId: subscription.id,
      subscriptionStatus: subscription.status,
      paymentMethodLast4: last4,
      paymentMethodBrand: brand,
      monthsCredited,
      nextChargeDate: billingStart.firstChargeDate,
      membershipStatus: settleResult.newStatus || "current",
      paidMonths: settleResult.newPaidMonths,
      becameEligible: settleResult.becameEligible || false,
    });
  } catch (error) {
    console.error("Error completing Terminal enrollment:", error);

    // Release the claim so the admin can retry straight away. Only an unsettled
    // claim is removed; once the months are credited the row stays.
    if (claimedPaymentId && supabase) {
      try {
        await supabase
          .from("payments")
          .delete()
          .eq("id", claimedPaymentId)
          .eq("status", "processing");
      } catch (releaseError) {
        console.error("Failed to release Terminal payment claim:", releaseError);
      }
    }

    const message = error instanceof Error ? error.message : "Failed to complete enrollment";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
