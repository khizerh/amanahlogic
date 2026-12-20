import { NextResponse } from "next/server";

import { MembershipsService } from "@/lib/database/memberships";
import { MembersService } from "@/lib/database/members";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import { sendAgreementEmail } from "@/lib/email/send-agreement";
import { issueAgreementSigningLink } from "@/lib/signing/issue-link";

interface SendAgreementBody {
  membershipId: string;
  memberId: string;
  templateVersion?: string;
  language?: "en" | "fa";
  sendEmail?: boolean; // Default true - set to false to skip email
  /**
   * Who signs. "payer" issues the link to the member's sponsor, who signs on
   * the member's behalf (most sponsored members have no email or login).
   * Default "member".
   */
  recipient?: "member" | "payer";
}

function fullName(m: { firstName: string; middleName?: string | null; lastName: string }): string {
  return `${m.firstName} ${m.middleName ? `${m.middleName} ` : ""}${m.lastName}`;
}

/**
 * POST /api/agreements/send
 *
 * Creates an agreement record, a single-use signing link, and emails it to the
 * member, or to their sponsor when recipient is "payer".
 * Returns a signing URL.
 */
export async function POST(req: Request) {
  try {
    const organizationId = await getOrganizationId();

    const {
      membershipId,
      memberId,
      templateVersion,
      language,
      sendEmail = true,
      recipient = "member",
    }: SendAgreementBody = await req.json();

    if (!membershipId || !memberId) {
      return NextResponse.json({ error: "membershipId and memberId are required" }, { status: 400 });
    }

    // Validate membership belongs to org
    const membership = await MembershipsService.getById(membershipId);
    if (!membership || membership.organizationId !== organizationId) {
      return NextResponse.json({ error: "Membership not found" }, { status: 404 });
    }

    // The member the agreement is for
    const member = await MembersService.getById(memberId);
    if (!member || member.id !== membership.memberId) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }

    // Who the link goes to
    let payer: Awaited<ReturnType<typeof MembersService.getById>> = null;
    if (recipient === "payer") {
      if (!membership.payerMemberId) {
        return NextResponse.json({ error: "This member has no sponsor to send the agreement to" }, { status: 400 });
      }
      payer = await MembersService.getById(membership.payerMemberId);
      if (!payer || payer.organizationId !== organizationId) {
        return NextResponse.json({ error: "Sponsor not found" }, { status: 404 });
      }
    }
    const signer = payer ?? member;

    if (sendEmail && !signer.email) {
      return NextResponse.json(
        {
          error: payer
            ? "Cannot send agreement: the sponsor has no email address"
            : "Cannot send agreement: member has no email address",
        },
        { status: 400 }
      );
    }

    // A sponsor reads the agreement in their own language; the member in theirs.
    const signerLanguage = ((payer ? payer.preferredLanguage : language || member.preferredLanguage) || "en") as
      | "en"
      | "fa";

    const link = await issueAgreementSigningLink({
      organizationId,
      membershipId,
      memberId,
      language: signerLanguage,
      signerMemberId: payer?.id ?? null,
      fallbackTemplateVersion: templateVersion,
      alignTemplateToLanguage: !!payer,
    });

    let emailResult = null;
    if (sendEmail) {
      emailResult = await sendAgreementEmail({
        to: signer.email!,
        memberName: fullName(signer),
        memberId: signer.id,
        organizationId,
        signUrl: link.signUrl,
        expiresAt: link.expiresAt,
        language: signerLanguage,
        onBehalfOfName: payer ? fullName(member) : undefined,
      });

      if (!emailResult.success) {
        console.warn("Failed to send agreement email:", emailResult.error);
        // Don't fail the request - agreement was created, email just didn't send
      }
    }

    return NextResponse.json({
      success: true,
      agreementId: link.agreement.id,
      signUrl: link.signUrl,
      expiresAt: link.expiresAt,
      emailSent: emailResult?.success ?? false,
      emailLogId: emailResult?.emailLogId,
      sentTo: payer ? "payer" : "member",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create agreement";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
