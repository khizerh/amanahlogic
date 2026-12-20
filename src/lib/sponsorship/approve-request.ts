/**
 * Reviewing and approving a sponsor's request (a "sponsored" row in
 * returning_applications, submitted from the member portal).
 *
 * previewSponsoredApproval() tells the admin what approving will do.
 * approveSponsoredRequest() does it:
 *
 *   1. creates the member and a membership that already names the sponsor as
 *      payer (the same "awaiting sponsor's card" state Assign Payer leaves),
 *   2. marks the request approved (the database refuses a second approval),
 *   3. starts billing: on the sponsor's saved card, or by emailing them a
 *      payment link (see approval-plan.ts for which and why),
 *   4. sends the agreement to whoever signs it, a portal invite if the member
 *      has an email of their own, and the sponsor's confirmation.
 *
 * Steps 1-2 are all-or-nothing. After that nothing is undone: a member who
 * exists with billing not yet started is a state the member page already
 * handles ("Start Auto-Pay on Sponsor's Card", "Resend Payment Link"), while
 * deleting a member after Stripe was touched is how money gets lost. Anything
 * that fails in 3-4 comes back as a warning for the admin.
 */

import "server-only";

import { MembersService } from "@/lib/database/members";
import { MembershipsService } from "@/lib/database/memberships";
import { OrganizationsService } from "@/lib/database/organizations";
import { OnboardingInvitesService } from "@/lib/database/onboarding-invites";
import { ReturningApplicationsService } from "@/lib/database/returning-applications";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import { isStripeConfigured, getCustomerDefaultPaymentMethod } from "@/lib/stripe";
import { startSponsoredAutoPay } from "@/lib/billing/sponsored-autopay";
import { createAutopaySetupLink } from "@/lib/billing/setup-link";
import { getTodayInOrgTimezone } from "@/lib/billing/invoice-generator";
import { issueAgreementSigningLink } from "@/lib/signing/issue-link";
import { sendAgreementEmail } from "@/lib/email/send-agreement";
import { sendMemberInviteEmail } from "@/lib/email/send-member-invite";
import { sendPaymentSetupEmail } from "@/lib/email";
import { sendSponsorshipApprovedEmail } from "@/lib/email/send-sponsorship-approved";
import {
  planSponsoredApproval,
  type SponsoredApprovalPlan,
  type SponsoredApprovalPlanOk,
} from "@/lib/sponsorship/approval-plan";
import { DEFAULT_BILLING_CONFIG } from "@/lib/types";
import type {
  Member,
  Membership,
  Organization,
  PaymentMethodDetails,
  ReturningApplicationWithPlan,
} from "@/lib/types";

export class SponsoredApprovalError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "SponsoredApprovalError";
  }
}

/** What the review sheet edits before approving. Falls back to what is saved on the request. */
export interface SponsoredReviewValues {
  /** "YYYY-MM-DD", or null / "" for someone who has never paid. */
  paidThrough?: string | null;
  enrollmentFeeStatus?: "unpaid" | "paid" | "waived";
}

export interface SponsoredApprovalPreview {
  plan: SponsoredApprovalPlan;
  sponsor: {
    id: string;
    name: string;
    email: string | null;
    hasCard: boolean;
    /** e.g. "VISA ending 4242" */
    cardLabel: string | null;
  };
  /** The email on the request already belongs to a member, so no login is created with it. */
  emailInUse: boolean;
  /** A portal invite goes to the new member (they gave an email nobody else uses). */
  invitesMember: boolean;
  /** Who is emailed the agreement to sign. */
  agreementGoesTo: "member" | "sponsor" | "nobody";
  /** Existing members with the same first and last name. Approving creates a NEW member. */
  possibleDuplicates: Array<{ memberId: string; name: string }>;
}

export interface SponsoredApprovalResult {
  memberId: string;
  membershipId: string;
  plan: SponsoredApprovalPlanOk;
  /** Auto-pay is on, on the sponsor's saved card. */
  autoPayStarted: boolean;
  paymentLinkSent: boolean;
  agreementSentTo: "member" | "sponsor" | null;
  memberInvited: boolean;
  /** Things that did not happen and need the admin's hand. */
  warnings: string[];
}

interface Context {
  application: ReturningApplicationWithPlan;
  org: Organization;
  sponsor: Member;
  sponsorMembership: Membership | null;
}

const fullName = (m: { firstName: string; middleName?: string | null; lastName: string }) =>
  `${m.firstName} ${m.middleName ? `${m.middleName} ` : ""}${m.lastName}`;

function cardLabel(details: PaymentMethodDetails | null | undefined): string | null {
  if (!details) return null;
  const d = details as { brand?: string; last4?: string; type?: string };
  if (!d.last4) return null;
  const kind = d.brand || (d.type === "us_bank_account" ? "Bank account" : "Card");
  return `${kind.toUpperCase()} ending ${d.last4}`;
}

/** Same test Assign Payer uses for "this payer has a card on file". */
function sponsorHasSavedCard(m: Membership | null): m is Membership & { stripeCustomerId: string } {
  return !!(m && m.autoPayEnabled && m.paymentMethod && m.stripeCustomerId);
}

async function loadContext(organizationId: string, applicationId: string): Promise<Context> {
  const application = await ReturningApplicationsService.getByIdWithPlan(applicationId);
  if (!application || application.organizationId !== organizationId) {
    throw new SponsoredApprovalError("Application not found", 404);
  }
  if (application.kind !== "sponsored") {
    throw new SponsoredApprovalError("This is not a sponsor request", 400);
  }
  if (!application.sponsorMemberId || !application.payerRelationship) {
    throw new SponsoredApprovalError(
      "The member who made this request is no longer on file, so it cannot be approved. Delete it and add the member from the Members page instead.",
      400
    );
  }
  if (!application.plan) throw new SponsoredApprovalError("Plan not found", 404);

  const [org, sponsor, sponsorMembership] = await Promise.all([
    OrganizationsService.getById(organizationId),
    MembersService.getById(application.sponsorMemberId),
    MembershipsService.getByMemberId(application.sponsorMemberId),
  ]);
  if (!org) throw new SponsoredApprovalError("Organization not found", 404);
  if (!sponsor || sponsor.organizationId !== organizationId) {
    throw new SponsoredApprovalError("The sponsor could not be found in this organization", 404);
  }
  return { application, org, sponsor, sponsorMembership };
}

function buildPlan(
  ctx: Context,
  values: SponsoredReviewValues,
  sponsorHasCard: boolean
): SponsoredApprovalPlan {
  const { application, org, sponsor, sponsorMembership } = ctx;
  const paidThrough =
    values.paidThrough !== undefined ? values.paidThrough || null : application.paidThrough;
  return planSponsoredApproval({
    plan: application.plan,
    org,
    billingFrequency: application.billingFrequency,
    relationship: application.payerRelationship,
    paidThrough,
    enrollmentFeeStatus: values.enrollmentFeeStatus ?? application.enrollmentFeeStatus,
    sponsor: {
      memberId: sponsor.id,
      hasCard: sponsorHasCard,
      hasEmail: !!sponsor.email,
      membership: sponsorMembership
        ? { status: sponsorMembership.status, payerMemberId: sponsorMembership.payerMemberId ?? null }
        : null,
    },
    today: getTodayInOrgTimezone(org.timezone || "America/Los_Angeles"),
    nowSeconds: Math.floor(Date.now() / 1000),
  });
}

/**
 * Is this email already on a member, in any letter case?
 *
 * Deliberately not MembersService.getByEmail: that one compares exactly, and
 * "Ahmad@Gmail.com" on file must count as taken when a sponsor types
 * "ahmad@gmail.com". Missing it would create a second member with the same
 * address and send them a login invite for someone else's account. A lookup
 * that fails counts as taken: the worst case is no login, which an admin can
 * add later.
 */
async function emailBelongsToAMember(organizationId: string, email: string): Promise<boolean> {
  const wanted = email.trim().toLowerCase();
  if (!wanted) return false;
  try {
    const supabase = await createClient();
    // ilike treats _ and % as wildcards, so this can return near-misses.
    // The exact comparison below decides.
    const { data, error } = await supabase
      .from("members")
      .select("email")
      .eq("organization_id", organizationId)
      .ilike("email", wanted)
      .limit(25);
    if (error) throw error;
    return (data || []).some((row) => String(row.email || "").trim().toLowerCase() === wanted);
  } catch (error) {
    console.error("[Sponsor request] email lookup failed; treating the email as taken:", error);
    return true;
  }
}

/** Members already on file with this first and last name (case ignored). */
async function findSameNameMembers(
  organizationId: string,
  firstName: string,
  lastName: string
): Promise<Array<{ memberId: string; name: string }>> {
  // ilike with no wildcards is a case-insensitive equals. Strip the pattern
  // characters so a stray % in a name cannot turn it into a search.
  const literal = (s: string) => s.replace(/[%_*\\]/g, "").trim();
  const first = literal(firstName);
  const last = literal(lastName);
  if (!first || !last) return [];
  try {
    const supabase = await createClient();
    const { data } = await supabase
      .from("members")
      .select("id, first_name, middle_name, last_name")
      .eq("organization_id", organizationId)
      .ilike("first_name", first)
      .ilike("last_name", last)
      .limit(5);
    return (data || []).map((m) => ({
      memberId: m.id as string,
      name: fullName({ firstName: m.first_name, middleName: m.middle_name, lastName: m.last_name }),
    }));
  } catch (error) {
    console.error("[Sponsor request] duplicate-name lookup failed:", error);
    return [];
  }
}

export async function previewSponsoredApproval(params: {
  organizationId: string;
  applicationId: string;
  values?: SponsoredReviewValues;
}): Promise<SponsoredApprovalPreview> {
  const ctx = await loadContext(params.organizationId, params.applicationId);
  const { application, sponsor, sponsorMembership } = ctx;

  const hasCard = sponsorHasSavedCard(sponsorMembership);
  const [emailInUse, possibleDuplicates] = await Promise.all([
    application.email ? emailBelongsToAMember(params.organizationId, application.email) : false,
    findSameNameMembers(params.organizationId, application.firstName, application.lastName),
  ]);
  const invitesMember = !!application.email && !emailInUse;

  return {
    plan: buildPlan(ctx, params.values ?? {}, hasCard),
    sponsor: {
      id: sponsor.id,
      name: fullName(sponsor),
      email: sponsor.email,
      hasCard,
      cardLabel: hasCard ? cardLabel(sponsorMembership?.paymentMethod) : null,
    },
    emailInUse,
    invitesMember,
    agreementGoesTo: invitesMember ? "member" : sponsor.email ? "sponsor" : "nobody",
    possibleDuplicates,
  };
}

export async function approveSponsoredRequest(params: {
  organizationId: string;
  applicationId: string;
  reviewedBy: string;
}): Promise<SponsoredApprovalResult> {
  const { organizationId, applicationId, reviewedBy } = params;

  if (!isStripeConfigured()) {
    throw new SponsoredApprovalError("Stripe is not configured", 503);
  }

  const ctx = await loadContext(organizationId, applicationId);
  const { application, org, sponsor, sponsorMembership } = ctx;
  if (application.status !== "pending") {
    throw new SponsoredApprovalError("Application has already been processed", 409);
  }

  // A card the ledger knows about but Stripe no longer has is no card: plan for a link instead.
  let savedCard: { id: string } | null = null;
  if (sponsorHasSavedCard(sponsorMembership)) {
    try {
      savedCard = await getCustomerDefaultPaymentMethod(sponsorMembership.stripeCustomerId);
    } catch (error) {
      console.error("[Sponsor request] could not read the sponsor's card from Stripe:", error);
    }
  }

  const plan = buildPlan(ctx, {}, !!savedCard);
  if (!plan.ok) throw new SponsoredApprovalError(plan.error, 400);

  // Mohib's rule: an email of their own that nobody else uses gets a login.
  // No email, or one already on another member, means no login (and the
  // members table would refuse the duplicate anyway).
  const emailTaken = application.email
    ? await emailBelongsToAMember(organizationId, application.email)
    : false;
  const memberEmail = application.email && !emailTaken ? application.email : null;

  // ---- 1. Member + membership (undone together if the request was taken meanwhile)
  const member = await MembersService.create({
    organizationId,
    firstName: application.firstName,
    middleName: application.middleName,
    lastName: application.lastName,
    email: memberEmail,
    phone: application.phone,
    address: application.address,
    spouseName: application.spouseName,
    children: application.children,
    emergencyContact: application.emergencyContact,
    // The form does not ask; a family usually shares the sponsor's language.
    preferredLanguage: sponsor.preferredLanguage || application.preferredLanguage,
    dateOfBirth: application.dateOfBirth,
  });

  const isAlreadyEligible = application.paidMonths >= DEFAULT_BILLING_CONFIG.eligibilityMonths;
  let membership: Membership;
  try {
    const created = await MembershipsService.create({
      organizationId,
      memberId: member.id,
      planId: application.planId,
      status: "pending",
      billingFrequency: application.billingFrequency,
      paidMonths: application.paidMonths,
      enrollmentFeeStatus: application.enrollmentFeeStatus,
      joinDate: null,
      nextPaymentDue: plan.nextPaymentDue,
      ...(plan.billingDay ? { billingAnniversaryDay: plan.billingDay } : {}),
      eligibleDate: isAlreadyEligible ? getTodayInOrgTimezone(org.timezone || "America/Los_Angeles") : null,
    });
    try {
      // The sponsor is on the row before any money moves. If billing fails
      // below, the member is simply "awaiting sponsor's card" and the member
      // page can start it.
      membership = await MembershipsService.update({
        id: created.id,
        payerMemberId: sponsor.id,
        payerRelationship: application.payerRelationship,
      });
    } catch (error) {
      await MembershipsService.delete(created.id).catch(() => {});
      throw error;
    }
  } catch (error) {
    await MembersService.delete(member.id).catch((e) =>
      console.error("[Sponsor request] could not remove the member after a failed approval:", e)
    );
    throw error;
  }

  // ---- 2. Mark approved. Null = another admin got there first.
  let approved;
  try {
    approved = await ReturningApplicationsService.approve(applicationId, reviewedBy, member.id, membership.id);
  } catch (error) {
    // The request is still pending, so a retry would make a second member.
    // (If the write did land after all, the request now points at this member
    // and the database refuses these deletes, which is the right outcome.)
    await MembershipsService.delete(membership.id).catch(() => {});
    await MembersService.delete(member.id).catch(() => {});
    throw error;
  }
  if (!approved) {
    await MembershipsService.delete(membership.id).catch(() => {});
    await MembersService.delete(member.id).catch(() => {});
    throw new SponsoredApprovalError("Application has already been processed", 409);
  }

  const result: SponsoredApprovalResult = {
    memberId: member.id,
    membershipId: membership.id,
    plan,
    autoPayStarted: false,
    paymentLinkSent: false,
    agreementSentTo: null,
    memberInvited: false,
    warnings: [],
  };
  const memberName = fullName(member);
  const sponsorName = fullName(sponsor);
  const sponsorLanguage = (sponsor.preferredLanguage || "en") as "en" | "fa";

  // ---- 3. Billing
  let firstChargeOn: string | null = plan.firstChargeOn;
  let firstChargeFailed = false;
  let chargedCents = plan.duesChargeCents;
  if (plan.route === "card_on_file" && savedCard && sponsorMembership?.stripeCustomerId) {
    try {
      const started = await startSponsoredAutoPay({
        organizationId,
        membership,
        payerMemberId: sponsor.id,
        payerRelationship: application.payerRelationship,
        payerCustomerId: sponsorMembership.stripeCustomerId,
        paymentMethodId: savedCard.id,
        paymentMethodDetails: sponsorMembership.paymentMethod ?? null,
        org,
        plan: application.plan,
        beneficiary: member,
      });
      result.autoPayStarted = true;
      firstChargeOn = started.quote.firstChargeOn;
      chargedCents = started.quote.chargeAmountCents ?? plan.duesChargeCents;
      if (started.subscriptionStatus !== "active" && started.subscriptionStatus !== "trialing") {
        firstChargeFailed = true;
        result.warnings.push(
          "Auto-pay was set up, but the sponsor's card was declined for the first payment. Sponsors are emailed about failed payments; check the member's page tomorrow and use \"Resend Payment Link\" if it is still unpaid."
        );
      }
    } catch (error) {
      console.error("[Sponsor request] auto-pay did not start:", error);
      result.warnings.push(
        `Auto-pay did not start (${error instanceof Error ? error.message : "unknown error"}). Open the member's page and use "Start Auto-Pay on Sponsor's Card".`
      );
    }
  } else {
    try {
      const link = await createAutopaySetupLink({
        organizationId,
        membershipId: membership.id,
        memberId: member.id,
        payerMemberId: sponsor.id,
      });
      await OnboardingInvitesService.create({
        organizationId,
        membershipId: membership.id,
        memberId: member.id,
        paymentMethod: "stripe",
        stripeSetupIntentId: link.setupIntentId,
        enrollmentFeeAmount: link.includesEnrollmentFee ? link.plan.enrollmentFee : 0,
        includesEnrollmentFee: link.includesEnrollmentFee,
        duesAmount: link.duesChargeCents / 100,
        billingFrequency: link.billingFrequency,
        plannedAmount: link.duesChargeCents / 100,
        sentAt: new Date().toISOString(),
      });
      const emailed = await sendPaymentSetupEmail({
        to: sponsor.email!,
        memberName: sponsor.firstName,
        memberId: sponsor.id,
        organizationId,
        checkoutUrl: link.url,
        planName: link.plan.name,
        enrollmentFee: link.includesEnrollmentFee ? link.enrollmentFeeChargeCents / 100 : undefined,
        duesAmount: link.duesChargeCents / 100,
        billingFrequency: link.billingFrequency,
        language: sponsorLanguage,
        firstChargeDate: link.nextPaymentDue
          ? new Date(link.nextPaymentDue).toLocaleDateString(sponsorLanguage === "fa" ? "fa-IR" : "en-US", {
              year: "numeric",
              month: "long",
              day: "numeric",
              timeZone: "UTC",
            })
          : undefined,
        payingForName: memberName,
        arrearsAmount: link.arrears.arrearsMonths > 0 ? link.arrears.chargeAmountCents / 100 : undefined,
        arrearsMonths: link.arrears.arrearsMonths > 0 ? link.arrears.arrearsMonths : undefined,
        arrearsPeriod: link.arrears.arrearsMonths > 0 ? link.arrears.periodLabel : undefined,
      });
      if (emailed.success) {
        result.paymentLinkSent = true;
      } else {
        result.warnings.push(
          `The payment link was created but the email to the sponsor failed (${emailed.error || "unknown error"}). Use "Resend Payment Link" on the member's page.`
        );
      }
    } catch (error) {
      console.error("[Sponsor request] payment link was not sent:", error);
      result.warnings.push(
        `The payment link was not sent (${error instanceof Error ? error.message : "unknown error"}). Use "Resend Payment Link" on the member's page.`
      );
    }
  }

  // ---- 4a. Agreement: the member signs if they have their own email, otherwise the sponsor signs for them.
  try {
    if (member.email) {
      const language = (member.preferredLanguage || "en") as "en" | "fa";
      const link = await issueAgreementSigningLink({
        organizationId,
        membershipId: membership.id,
        memberId: member.id,
        language,
      });
      const sent = await sendAgreementEmail({
        to: member.email,
        memberName,
        memberId: member.id,
        organizationId,
        signUrl: link.signUrl,
        expiresAt: link.expiresAt,
        language,
      });
      if (sent.success) result.agreementSentTo = "member";
    } else if (sponsor.email) {
      const link = await issueAgreementSigningLink({
        organizationId,
        membershipId: membership.id,
        memberId: member.id,
        language: sponsorLanguage,
        signerMemberId: sponsor.id,
        alignTemplateToLanguage: true,
      });
      const sent = await sendAgreementEmail({
        to: sponsor.email,
        memberName: sponsorName,
        memberId: sponsor.id,
        organizationId,
        signUrl: link.signUrl,
        expiresAt: link.expiresAt,
        language: sponsorLanguage,
        onBehalfOfName: memberName,
      });
      if (sent.success) result.agreementSentTo = "sponsor";
    }
    if (!result.agreementSentTo) {
      result.warnings.push('The agreement email was not sent. Send it from the member\'s page.');
    }
  } catch (error) {
    console.error("[Sponsor request] agreement was not sent:", error);
    result.warnings.push('The agreement email was not sent. Send it from the member\'s page.');
  }

  // ---- 4b. Portal invite, only for a member with an email of their own.
  if (member.email) {
    try {
      const service = createServiceRoleClient();
      const { data: invite, error: inviteError } = await service
        .from("member_invites")
        .insert({ organization_id: organizationId, member_id: member.id, email: member.email })
        .select()
        .single();
      if (inviteError) throw inviteError;
      const sent = await sendMemberInviteEmail({
        to: member.email,
        memberName,
        memberId: member.id,
        organizationId,
        inviteUrl: `${process.env.NEXT_PUBLIC_APP_URL}/portal/accept-invite?token=${invite.token}`,
        expiresAt: invite.expires_at,
        language: (member.preferredLanguage || "en") as "en" | "fa",
      });
      result.memberInvited = !!sent.success;
    } catch (error) {
      console.error("[Sponsor request] portal invite was not sent:", error);
      result.warnings.push('The portal invite was not sent. Use "Send Invite" on the member\'s page.');
    }
  }

  // ---- 4c. The sponsor's confirmation with the amount and the date. On the
  // link route the payment-setup email above already carries both.
  // Not sent when the first charge was declined: "charged today" would be untrue,
  // and the failed-payment email already went to them.
  if (result.autoPayStarted && !firstChargeFailed && sponsor.email) {
    try {
      const today = getTodayInOrgTimezone(org.timezone || "America/Los_Angeles");
      await sendSponsorshipApprovedEmail({
        to: sponsor.email,
        recipientName: sponsor.firstName,
        recipientMemberId: sponsor.id,
        memberName,
        organizationId,
        amount: (chargedCents / 100).toFixed(2),
        chargedToday: !firstChargeOn,
        chargeDate: firstChargeOn ?? today,
        planName: application.plan.name,
        billingFrequency: plan.billingFrequency,
        paymentMethodLabel: cardLabel(sponsorMembership?.paymentMethod) ?? "your card on file",
        sponsorSigns: result.agreementSentTo === "sponsor",
        language: sponsorLanguage,
      });
    } catch (error) {
      console.error("[Sponsor request] confirmation email was not sent:", error);
    }
  }

  return result;
}
