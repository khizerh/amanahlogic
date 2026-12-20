import { Metadata } from "next";
import { MembersService } from "@/lib/database/members";
import { MembershipsService } from "@/lib/database/memberships";

export const metadata: Metadata = {
  title: "Member Details",
};
import { PaymentsService } from "@/lib/database/payments";
import { EmailLogsService } from "@/lib/database/email-logs";
import { MemberDetailClient } from "./client";
import { AgreementsService } from "@/lib/database/agreements";
import { AgreementSigningLinksService } from "@/lib/database/agreement-links";
import {
  AgreementTemplatesService,
  resolveTemplateUrl,
} from "@/lib/database/agreement-templates";
import { OnboardingInvitesService } from "@/lib/database/onboarding-invites";
import { OrganizationsService } from "@/lib/database/organizations";
import { PlansService } from "@/lib/database/plans";
import { calculateFees } from "@/lib/stripe";
import { resolvePlatformFee } from "@/lib/billing/platform-fee";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import { createServiceRoleClient } from "@/lib/supabase/server";
import Header from "@/components/Header";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import Link from "next/link";

interface MemberDetailPageProps {
  params: Promise<{ id: string }>;
}

export default async function MemberDetailPage({ params }: MemberDetailPageProps) {
  const { id } = await params;
  const organizationId = await getOrganizationId();

  // Fetch all data in parallel - with org scoping for security
  const [memberData, payments, emailLogs, agreements, onboardingInvite, org, plans] = await Promise.all([
    MembersService.getByIdWithMembership(id, organizationId),
    PaymentsService.getByMember(id, organizationId),
    EmailLogsService.getByMemberId(id, organizationId),
    AgreementsService.getByMemberId(id),
    OnboardingInvitesService.getByMemberIdWithDetails(id, organizationId),
    OrganizationsService.getById(organizationId),
    PlansService.getActive(organizationId),
  ]);

  // Get the most recent agreement (first in array since it's sorted by created_at desc)
  const agreement = agreements.length > 0 ? agreements[0] : null;

  // Fetch payer info if this member has a payer
  let payerMember: {
    id: string;
    firstName: string;
    middleName: string | null;
    lastName: string;
    /** The payer can be emailed (agreement to sign on the member's behalf, payment links). */
    hasEmail: boolean;
    /** The payer has a card on file, so this member's auto-pay can start on it. */
    hasCard: boolean;
  } | null = null;
  if (memberData?.membership?.payerMemberId) {
    const payer = await MembersService.getById(memberData.membership.payerMemberId);
    if (payer) {
      const payerMembership = await MembershipsService.getByMemberId(payer.id);
      payerMember = {
        id: payer.id,
        firstName: payer.firstName,
        middleName: payer.middleName,
        lastName: payer.lastName,
        hasEmail: !!payer.email,
        hasCard: !!(
          payerMembership?.autoPayEnabled &&
          payerMembership.paymentMethod &&
          payerMembership.stripeCustomerId
        ),
      };
    }
  }

  // Fetch sponsored members if this member sponsors others
  const sponsoredMembers = memberData
    ? await MembershipsService.getByPayerMemberId(id, organizationId)
    : [];

  // Fetch combined payment history across sponsor + all sponsored members
  let sponsoredPayments: Awaited<ReturnType<typeof PaymentsService.getByMultipleMembers>> = [];
  if (sponsoredMembers.length > 0) {
    const allMemberIds = [id, ...sponsoredMembers.map(s => s.memberId)];
    sponsoredPayments = await PaymentsService.getByMultipleMembers(allMemberIds, organizationId);
  }

  if (!memberData) {
    return (
      <>
        <Header />
        <div className="min-h-screen">
          <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
            <Card className="p-8 text-center">
              <p className="text-muted-foreground">Member not found</p>
              <Button asChild className="mt-4">
                <Link href="/members">Back to Members</Link>
              </Button>
            </Card>
          </div>
        </div>
      </>
    );
  }

  // Resolve template URL for preview (fallback to public PDFs if not found)
  let agreementTemplateUrl: string | null = null;
  if (agreement?.templateVersion) {
    const template = await AgreementTemplatesService.getByVersion(organizationId, agreement.templateVersion);
    if (template) {
      agreementTemplateUrl = await resolveTemplateUrl(template.storagePath);
    } else {
      // Fallback to public files
      agreementTemplateUrl = agreement.templateVersion.includes("fa")
        ? "/Masjid Muhajireen Bylaws 2 (Dari).pdf"
        : "/Masjid Muhajireen Agreement.pdf";
    }
  }

  // Get the signing URL if agreement exists and isn't signed
  let agreementSignUrl: string | null = null;
  if (agreement && !agreement.signedAt) {
    const signingLink = await AgreementSigningLinksService.getActiveByAgreementId(agreement.id);
    if (signingLink) {
      agreementSignUrl = `${process.env.NEXT_PUBLIC_APP_URL || ""}/sign/${signingLink.token}`;
    }
  }

  // Get the portal invite URL if member hasn't enrolled yet
  let portalInviteUrl: string | null = null;
  if (memberData && !memberData.userId) {
    const supabase = createServiceRoleClient();
    const { data: invite } = await supabase
      .from("member_invites")
      .select("token")
      .eq("member_id", id)
      .eq("status", "pending")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (invite) {
      portalInviteUrl = `${process.env.NEXT_PUBLIC_APP_URL || ""}/portal/accept-invite?token=${invite.token}`;
    }
  }

  // One month of dues as the member is charged (fees included) — the past-dues
  // prompt uses it to show what a resend link will collect.
  const monthlyDuesCents = Math.round((memberData?.plan?.pricing?.monthly ?? 0) * 100);
  const monthlyDuesCharge =
    calculateFees(
      monthlyDuesCents,
      resolvePlatformFee(
        {
          platformFees: org?.platformFees,
          platformFeeDiscounts: org?.platformFeeDiscounts,
          payerMemberId: memberData?.membership?.payerMemberId,
          payerRelationship: memberData?.membership?.payerRelationship,
        },
        "monthly"
      ),
      org?.passFeesToMember ?? false
    ).chargeAmountCents / 100;

  return (
    <MemberDetailClient
      initialMember={memberData}
      initialPayments={payments}
      initialEmails={emailLogs}
      initialAgreement={agreement || null}
      agreementTemplateUrl={agreementTemplateUrl}
      agreementSignUrl={agreementSignUrl}
      onboardingInvite={onboardingInvite}
      portalInviteUrl={portalInviteUrl}
      passFeesToMember={org?.passFeesToMember ?? false}
      monthlyDuesCharge={monthlyDuesCharge}
      plans={plans}
      payerMember={payerMember}
      sponsoredMembers={sponsoredMembers}
      sponsoredPayments={sponsoredPayments}
    />
  );
}
