"use server";

import { headers } from "next/headers";
import { MemberPortalService } from "@/lib/database/member-portal";
import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  isStripeConfigured,
  createCustomerPortalSession,
  isStripeConfigurationError,
  isStripeResourceMissingError,
} from "@/lib/stripe";
import type { MemberDashboardData, MemberPaymentHistory } from "@/lib/database/member-portal";
import { createAutopaySetupLink, SetupLinkError } from "@/lib/billing/setup-link";
import { MembershipsService } from "@/lib/database/memberships";
import { MembersService } from "@/lib/database/members";
import { issueAgreementSigningLink } from "@/lib/signing/issue-link";

/**
 * Get member context from request headers (set by middleware)
 */
async function getMemberContext(): Promise<{ memberId: string; organizationId: string } | null> {
  const headersList = await headers();
  const memberId = headersList.get("x-member-id");
  const organizationId = headersList.get("x-organization-id");

  if (!memberId || !organizationId) {
    return null;
  }

  return { memberId, organizationId };
}

/**
 * Get dashboard data for current member
 */
export async function getMemberDashboard(): Promise<{
  success: boolean;
  data?: MemberDashboardData;
  error?: string;
}> {
  try {
    const context = await getMemberContext();
    if (!context) {
      return { success: false, error: "Not authenticated" };
    }

    const data = await MemberPortalService.getDashboardData(
      context.memberId,
      context.organizationId
    );

    if (!data) {
      return { success: false, error: "Member not found" };
    }

    return { success: true, data };
  } catch (error) {
    console.error("Error fetching dashboard:", error);
    return { success: false, error: "Failed to load dashboard" };
  }
}

/**
 * Get payment history for current member
 */
export async function getMemberPayments(): Promise<{
  success: boolean;
  data?: MemberPaymentHistory;
  error?: string;
}> {
  try {
    const context = await getMemberContext();
    if (!context) {
      return { success: false, error: "Not authenticated" };
    }

    const data = await MemberPortalService.getPaymentHistory(
      context.memberId,
      context.organizationId
    );

    return { success: true, data };
  } catch (error) {
    console.error("Error fetching payments:", error);
    return { success: false, error: "Failed to load payments" };
  }
}

/**
 * Update member profile
 */
export async function updateMemberProfile(updates: {
  phone?: string;
  address?: {
    street: string;
    city: string;
    state: string;
    zip: string;
  };
  emergencyContact?: {
    name: string;
    phone: string;
  };
  preferredLanguage?: "en" | "fa";
}): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    const context = await getMemberContext();
    if (!context) {
      return { success: false, error: "Not authenticated" };
    }

    await MemberPortalService.updateProfile(
      context.memberId,
      context.organizationId,
      updates
    );

    return { success: true };
  } catch (error) {
    console.error("Error updating profile:", error);
    return { success: false, error: "Failed to update profile" };
  }
}

/**
 * Get Stripe portal URL for managing payment methods
 */
export async function getStripePortalUrl(): Promise<{
  success: boolean;
  url?: string;
  error?: string;
}> {
  try {
    const context = await getMemberContext();
    if (!context) {
      return { success: false, error: "Not authenticated" };
    }

    if (!isStripeConfigured()) {
      return { success: false, error: "Payment system is not configured" };
    }

    // Look up membership's Stripe customer ID
    const supabase = createServiceRoleClient();
    const { data: membership } = await supabase
      .from("memberships")
      .select("stripe_customer_id, payer_member_id")
      .eq("member_id", context.memberId)
      .eq("organization_id", context.organizationId)
      .single();

    if (membership?.payer_member_id) {
      return { success: false, error: "Your dues are managed by another member. Contact your organization for billing questions." };
    }

    if (!membership?.stripe_customer_id) {
      return { success: false, error: "No payment method on file. Contact your organization to set up payments." };
    }

    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3003";
    const returnUrl = `${baseUrl}/portal/profile`;

    try {
      const portalSession = await createCustomerPortalSession({
        customerId: membership.stripe_customer_id,
        returnUrl,
      });
      return { success: true, url: portalSession.url };
    } catch (error) {
      if (isStripeConfigurationError(error)) {
        return { success: false, error: "Payment portal is not configured. Please contact support." };
      }
      if (isStripeResourceMissingError(error)) {
        return { success: false, error: "Payment account not found. Please contact your organization." };
      }
      throw error;
    }
  } catch (error) {
    console.error("Error getting Stripe portal:", error);
    return { success: false, error: "Failed to access payment portal" };
  }
}

/**
 * Self-serve restart after Stripe cancelled the member's subscription for
 * non-payment. Returns the hosted card-setup URL; past dues owed as of today
 * are included automatically (the member sees the breakdown before paying).
 *
 * Members on a live subscription use getStripePortalUrl() instead; members
 * whose dues are paid by someone else are sent back to the organization.
 */
export async function getAutopaySetupUrl(): Promise<{
  success: boolean;
  url?: string;
  error?: string;
}> {
  try {
    const context = await getMemberContext();
    if (!context) {
      return { success: false, error: "Not authenticated" };
    }

    if (!isStripeConfigured()) {
      return { success: false, error: "Payment system is not configured" };
    }

    const supabase = createServiceRoleClient();
    const { data: membership } = await supabase
      .from("memberships")
      .select("id, payer_member_id, auto_pay_enabled, stripe_subscription_id")
      .eq("member_id", context.memberId)
      .eq("organization_id", context.organizationId)
      .single();

    if (!membership) {
      return { success: false, error: "Membership not found" };
    }
    if (membership.payer_member_id) {
      return { success: false, error: "Your dues are managed by another member. Contact your organization for billing questions." };
    }
    if (membership.auto_pay_enabled && membership.stripe_subscription_id) {
      return { success: false, error: "Auto-pay is already active. Use Manage Payment Method to change your card." };
    }

    const link = await createAutopaySetupLink({
      organizationId: context.organizationId,
      membershipId: membership.id,
      memberId: context.memberId,
      client: supabase,
    });

    return { success: true, url: link.url };
  } catch (error) {
    if (error instanceof SetupLinkError) {
      return { success: false, error: error.message };
    }
    console.error("Error creating autopay setup link:", error);
    return { success: false, error: "Failed to start payment setup" };
  }
}

/**
 * A sponsor signs the membership agreement on behalf of a member they pay for.
 *
 * Most sponsored members have no email or login, so nobody could ever sign for
 * them and they sat at "pending" for good. Only the member recorded as the
 * payer on that membership may do this; the signing page and the stored
 * agreement both say it was signed by the sponsor on the member's behalf.
 *
 * Returns the path of a fresh single-use signing link.
 */
export async function startSponsoredAgreementSigning(membershipId: string): Promise<{
  success: boolean;
  url?: string;
  error?: string;
}> {
  try {
    const context = await getMemberContext();
    if (!context) {
      return { success: false, error: "Not authenticated" };
    }
    if (!membershipId || typeof membershipId !== "string") {
      return { success: false, error: "Membership not found" };
    }

    const supabase = createServiceRoleClient();
    const membership = await MembershipsService.getById(membershipId, supabase);
    // Same answer whether it does not exist or is not theirs.
    if (
      !membership ||
      membership.organizationId !== context.organizationId ||
      membership.payerMemberId !== context.memberId ||
      membership.memberId === context.memberId
    ) {
      return { success: false, error: "Membership not found" };
    }
    if (membership.status === "cancelled") {
      return { success: false, error: "This membership is cancelled." };
    }
    if (membership.agreementSignedAt) {
      return { success: false, error: "This agreement has already been signed." };
    }

    const sponsor = await MembersService.getById(context.memberId, supabase);
    if (!sponsor) {
      return { success: false, error: "Not authenticated" };
    }

    const link = await issueAgreementSigningLink({
      organizationId: context.organizationId,
      membershipId: membership.id,
      memberId: membership.memberId,
      language: (sponsor.preferredLanguage as "en" | "fa") || "en",
      signerMemberId: sponsor.id,
      alignTemplateToLanguage: true,
      client: supabase,
    });

    return { success: true, url: link.signPath };
  } catch (error) {
    console.error("Error starting sponsored agreement signing:", error);
    return { success: false, error: "Could not open the agreement. Please try again." };
  }
}
