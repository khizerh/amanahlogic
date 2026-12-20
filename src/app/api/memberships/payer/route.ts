import { NextResponse } from "next/server";

import { MembershipsService } from "@/lib/database/memberships";
import { MembersService } from "@/lib/database/members";
import { PlansService } from "@/lib/database/plans";
import { OrganizationsService } from "@/lib/database/organizations";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import {
  isStripeConfigured,
  stripe,
  getOrCreateStripeCustomer,
  getCustomerDefaultPaymentMethod,
  createSetupIntent,
  calculateFees,
  cancelSubscription,
  enrollmentPassesFees,
} from "@/lib/stripe";
import { startSponsoredAutoPay, SponsoredAutoPayError } from "@/lib/billing/sponsored-autopay";
import { resolvePlatformFee, isPayerRelationship, PAYER_RELATIONSHIPS, type PayerRelationship } from "@/lib/billing/platform-fee";
import { sendPaymentSetupEmail } from "@/lib/email";
import { sendAgreementEmail } from "@/lib/email/send-agreement";
import { issueAgreementSigningLink } from "@/lib/signing/issue-link";
import type { BillingFrequency } from "@/lib/types";

interface AssignPayerBody {
  membershipId: string;
  payerMemberId: string;
  /**
   * Who the beneficiary is to the payer. Drives the platform-fee discount.
   * Optional only when re-running for the payer already on the membership
   * (starting auto-pay for a member stuck "awaiting sponsor"): the
   * relationship on the row is kept.
   */
  relationship?: PayerRelationship;
}

interface RemovePayerBody {
  membershipId: string;
}

/**
 * POST /api/memberships/payer — Assign a payer to a membership and set up auto-pay
 *
 * Also the way to start auto-pay for a member whose payer was assigned before
 * they had a card: call it again with the same payer. If the payer has a card
 * now, the subscription is created on it; if not, they are emailed a new link.
 */
export async function POST(req: Request) {
  try {
    const organizationId = await getOrganizationId();

    if (!isStripeConfigured() || !stripe) {
      return NextResponse.json(
        { error: "Stripe is not configured" },
        { status: 503 }
      );
    }

    const body: AssignPayerBody = await req.json();
    const { membershipId, payerMemberId } = body;

    if (!membershipId || !payerMemberId) {
      return NextResponse.json(
        { error: "membershipId and payerMemberId are required" },
        { status: 400 }
      );
    }

    // Get beneficiary's membership
    const membership = await MembershipsService.getById(membershipId);
    if (!membership || membership.organizationId !== organizationId) {
      return NextResponse.json({ error: "Membership not found" }, { status: 404 });
    }

    // Same payer as the one already on the row: this is a retry for a member
    // still awaiting their sponsor's card, not a new assignment.
    const isRetryForSamePayer = membership.payerMemberId === payerMemberId;

    const relationship: PayerRelationship | null = isPayerRelationship(body.relationship)
      ? body.relationship
      : isRetryForSamePayer
        ? membership.payerRelationship
        : null;
    if (!isRetryForSamePayer && !relationship) {
      return NextResponse.json(
        { error: `relationship must be one of: ${PAYER_RELATIONSHIPS.join(", ")}` },
        { status: 400 }
      );
    }

    // Get beneficiary member
    const beneficiary = await MembersService.getById(membership.memberId);
    if (!beneficiary) {
      return NextResponse.json({ error: "Beneficiary member not found" }, { status: 404 });
    }

    // Get payer member
    const payer = await MembersService.getById(payerMemberId);
    if (!payer || payer.organizationId !== organizationId) {
      return NextResponse.json({ error: "Payer member not found in this organization" }, { status: 404 });
    }

    // Validation: payer ≠ beneficiary
    if (payerMemberId === membership.memberId) {
      return NextResponse.json(
        { error: "A member cannot be their own payer" },
        { status: 400 }
      );
    }

    // Validation: beneficiary doesn't already have auto-pay enabled
    if (membership.autoPayEnabled && membership.stripeSubscriptionId) {
      return NextResponse.json(
        { error: "Member already has auto-pay enabled. Switch to manual first." },
        { status: 400 }
      );
    }

    // Validation: beneficiary doesn't already have a different payer
    if (membership.payerMemberId && !isRetryForSamePayer) {
      return NextResponse.json(
        { error: "Member already has a payer assigned. Remove existing payer first." },
        { status: 400 }
      );
    }

    // Validation: payer is not paid-for by someone else (no chain-paying)
    const payerMembership = await MembershipsService.getByMemberId(payerMemberId);
    if (payerMembership?.payerMemberId) {
      return NextResponse.json(
        { error: "Cannot assign a payer who is paid for by another member" },
        { status: 400 }
      );
    }

    // Validation: beneficiary is not already a payer for others (Risk #8)
    const beneficiaryPayingFor = await MembershipsService.getByPayerMemberId(
      membership.memberId,
      organizationId
    );
    if (beneficiaryPayingFor.length > 0) {
      return NextResponse.json(
        { error: "Cannot assign a payer to a member who is paying for others. Remove their payer relationships first." },
        { status: 400 }
      );
    }

    // Get plan for pricing
    const plan = await PlansService.getById(membership.planId);
    if (!plan) {
      return NextResponse.json({ error: "Plan not found" }, { status: 404 });
    }

    // Get org for fee settings
    const org = await OrganizationsService.getById(organizationId);
    if (!org) {
      return NextResponse.json({ error: "Organization not found" }, { status: 404 });
    }

    // Calculate dues amount
    const billingFrequency = membership.billingFrequency || "monthly";
    let priceAmount: number;
    switch (billingFrequency) {
      case "biannual": priceAmount = plan.pricing.biannual; break;
      case "annual": priceAmount = plan.pricing.annual; break;
      default: priceAmount = plan.pricing.monthly;
    }
    const duesAmountCents = Math.round(priceAmount * 100);

    const beneficiaryName = `${beneficiary.firstName} ${beneficiary.middleName ? `${beneficiary.middleName} ` : ''}${beneficiary.lastName}`;
    const payerName = `${payer.firstName} ${payer.middleName ? `${payer.middleName} ` : ''}${payer.lastName}`;

    // A sponsored member with no email cannot receive their own agreement, so
    // on a new assignment it goes to the sponsor to sign on their behalf.
    // Best effort: the assignment stands whether or not this email goes out
    // (the sponsor can also sign from their portal, and the admin can resend).
    const sendAgreementToSponsor = async (): Promise<boolean> => {
      if (isRetryForSamePayer || membership.agreementSignedAt || beneficiary.email || !payer.email) return false;
      try {
        const signerLanguage = (payer.preferredLanguage || "en") as "en" | "fa";
        const link = await issueAgreementSigningLink({
          organizationId,
          membershipId: membership.id,
          memberId: beneficiary.id,
          language: signerLanguage,
          signerMemberId: payer.id,
          alignTemplateToLanguage: true,
        });
        const result = await sendAgreementEmail({
          to: payer.email,
          memberName: payerName,
          memberId: payer.id,
          organizationId,
          signUrl: link.signUrl,
          expiresAt: link.expiresAt,
          language: signerLanguage,
          onBehalfOfName: beneficiaryName,
        });
        return !!result.success;
      } catch (agreementError) {
        console.error("[Payer] Could not send the agreement to the sponsor:", agreementError);
        return false;
      }
    };

    // Check if payer has a card on file
    const payerHasCard = payerMembership?.autoPayEnabled && payerMembership?.paymentMethod && payerMembership?.stripeCustomerId;

    if (payerHasCard && payerMembership?.stripeCustomerId) {
      // =============================================
      // PATH A: Payer has card → create subscription immediately (atomic)
      // =============================================

      // Get payer's default payment method from Stripe
      const payerPm = await getCustomerDefaultPaymentMethod(payerMembership.stripeCustomerId);
      if (!payerPm) {
        return NextResponse.json(
          { error: "Payer's card could not be found in Stripe. Please have them set up payment again." },
          { status: 400 }
        );
      }

      // Stripe first, then the ledger; the helper cancels the subscription
      // again if the ledger write fails. A member paid through a future date
      // keeps it as their first charge, anyone else is charged one period now.
      let started;
      try {
        started = await startSponsoredAutoPay({
          organizationId,
          membership,
          payerMemberId,
          payerRelationship: relationship,
          payerCustomerId: payerMembership.stripeCustomerId,
          paymentMethodId: payerPm.id,
          paymentMethodDetails: payerMembership.paymentMethod,
          org,
          plan,
          beneficiary,
        });
      } catch (error) {
        if (error instanceof SponsoredAutoPayError) {
          return NextResponse.json(
            { error: error.message },
            { status: error.stage === "ledger" ? 500 : error.stage === "busy" ? 409 : 400 }
          );
        }
        throw error;
      }
      const subscription = { id: started.subscriptionId, status: started.subscriptionStatus };
      const agreementSentToPayer = await sendAgreementToSponsor();

      return NextResponse.json({
        success: true,
        agreementSentToPayer,
        subscriptionCreated: true,
        subscriptionId: subscription.id,
        subscriptionStatus: subscription.status,
      });
    } else {
      // =============================================
      // PATH B: Payer has no card → send payment setup link
      // =============================================

      if (!payer.email) {
        return NextResponse.json(
          { error: "Payer has no email address. Cannot send payment setup link." },
          { status: 400 }
        );
      }

      // Get or create Stripe customer using PAYER's details (Risk #1)
      const payerCustomerId = await getOrCreateStripeCustomer({
        memberId: payer.id,
        membershipId: payerMembership?.id || membership.id, // Use payer's membership if they have one
        email: payer.email,
        name: payerName,
        organizationId,
      });

      // Save payer_member_id on beneficiary's membership (intentional "awaiting setup" state).
      // The relationship must land before the link is used: the setup page and the
      // setup_intent.succeeded webhook read it from the row to price the fee.
      await MembershipsService.update({
        id: membershipId,
        payerMemberId,
        payerRelationship: relationship,
        stripeCustomerId: payerCustomerId,
      });

      // Determine if beneficiary is current
      const memberIsCurrent = membership.nextPaymentDue
        ? new Date(membership.nextPaymentDue) > new Date()
        : false;
      const nextPaymentDue = memberIsCurrent ? membership.nextPaymentDue : undefined;

      // Check if enrollment fee should be included
      const includeEnrollmentFee = membership.enrollmentFeeStatus === "unpaid";

      // Create SetupIntent with beneficiary's membership_id + payer metadata
      const setupResult = await createSetupIntent({
        customerId: payerCustomerId,
        membershipId: membership.id,
        memberId: membership.memberId,
        organizationId,
        planName: plan.name,
        duesAmountCents,
        enrollmentFeeAmountCents: includeEnrollmentFee ? Math.round(plan.enrollmentFee * 100) : 0,
        billingFrequency: billingFrequency as "monthly" | "biannual" | "annual",
        passFeesToMember: org.passFeesToMember || false,
        passFeesOnEnrollment: enrollmentPassesFees(org),
        stripeConnectAccountId: org.stripeConnectId && org.stripeOnboarded ? org.stripeConnectId : undefined,
        memberIsCurrent,
        nextPaymentDue: nextPaymentDue || undefined,
        payerMemberId,
        payerForMemberName: beneficiaryName,
      });

      // Send payment setup email to PAYER
      const fees = calculateFees(
        duesAmountCents,
        resolvePlatformFee(
          {
            platformFees: org.platformFees,
            platformFeeDiscounts: org.platformFeeDiscounts,
            payerMemberId,
            payerRelationship: relationship,
          },
          billingFrequency as BillingFrequency
        ),
        org.passFeesToMember || false
      );

      await sendPaymentSetupEmail({
        to: payer.email,
        memberName: payer.firstName, // Payer's name for greeting
        memberId: payer.id,
        organizationId,
        checkoutUrl: setupResult.url,
        planName: plan.name,
        duesAmount: fees.chargeAmountCents / 100,
        billingFrequency,
        language: payer.preferredLanguage || "en",
        payingForName: beneficiaryName,
      });

      const agreementSentToPayer = await sendAgreementToSponsor();

      return NextResponse.json({
        success: true,
        agreementSentToPayer,
        paymentLinkSent: true,
        paymentUrl: setupResult.url,
        payerEmail: payer.email,
      });
    }
  } catch (error) {
    console.error("Error assigning payer:", error);
    const message = error instanceof Error ? error.message : "Failed to assign payer";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * DELETE /api/memberships/payer — Remove payer from a membership
 */
export async function DELETE(req: Request) {
  try {
    const organizationId = await getOrganizationId();

    const { membershipId }: RemovePayerBody = await req.json();

    if (!membershipId) {
      return NextResponse.json(
        { error: "membershipId is required" },
        { status: 400 }
      );
    }

    const membership = await MembershipsService.getById(membershipId);
    if (!membership || membership.organizationId !== organizationId) {
      return NextResponse.json({ error: "Membership not found" }, { status: 404 });
    }

    if (!membership.payerMemberId) {
      return NextResponse.json(
        { error: "This membership does not have a payer assigned" },
        { status: 400 }
      );
    }

    // Cancel Stripe subscription if it exists
    if (membership.stripeSubscriptionId) {
      try {
        await cancelSubscription(membership.stripeSubscriptionId);
      } catch (error) {
        console.warn("Failed to cancel payer subscription:", error);
        // Continue — subscription may already be cancelled or not exist
      }
    }

    // Clear all payer and Stripe fields
    await MembershipsService.update({
      id: membershipId,
      payerMemberId: null,
      payerRelationship: null,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      autoPayEnabled: false,
      subscriptionStatus: null,
      paymentMethod: null,
    });

    return NextResponse.json({
      success: true,
      message: "Payer removed and subscription cancelled",
    });
  } catch (error) {
    console.error("Error removing payer:", error);
    const message = error instanceof Error ? error.message : "Failed to remove payer";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
