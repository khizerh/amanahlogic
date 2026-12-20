import { NextResponse } from "next/server";
import { headers } from "next/headers";
import { AgreementSigningLinksService } from "@/lib/database/agreement-links";
import { AgreementsService } from "@/lib/database/agreements";
import { MembershipsService } from "@/lib/database/memberships";
import { MembersService } from "@/lib/database/members";
import { PlansService } from "@/lib/database/plans";
import { OnboardingInvitesService } from "@/lib/database/onboarding-invites";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { uploadSignedPdf, uploadSignatureImage } from "@/lib/signing/storage";
import { stampAgreementPdf } from "@/lib/signing/stamp-pdf";
import { validateSignaturePayload } from "@/lib/signing/validation";
import type { SignAgreementPayload } from "@/lib/signing/validation";

/**
 * POST /api/agreements/sign
 *
 * Public endpoint called by the signer page after signature is captured.
 * Validates token, stamps PDF, uploads it, updates agreement + membership.
 */
export async function POST(req: Request) {
  try {
    const headersList = await headers();
    const payload = (await req.json()) as SignAgreementPayload;

    // Capture IP from headers (Vercel/Cloudflare/nginx set these)
    const clientIp =
      headersList.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      headersList.get("x-real-ip") ||
      headersList.get("cf-connecting-ip") ||
      "unknown";

    // Use server-captured IP, fallback to client-provided (if any)
    payload.ipAddress = clientIp;

    const validationError = validateSignaturePayload(payload);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    // Use service role — this is a public endpoint called by unauthenticated signers
    const serviceClient = createServiceRoleClient();

    // Validate signing link
    const link = await AgreementSigningLinksService.getActiveByToken(payload.token);
    if (!link) {
      return NextResponse.json({ error: "Invalid or expired link" }, { status: 400 });
    }

    const agreement = await AgreementsService.getById(link.agreementId, serviceClient);
    if (!agreement) {
      return NextResponse.json({ error: "Agreement not found" }, { status: 404 });
    }

    // A reminder can leave a member's link and their sponsor's link both
    // live for one agreement. Whoever signs first settles it.
    if (agreement.signedAt) {
      return NextResponse.json({ error: "This agreement has already been signed." }, { status: 409 });
    }

    // Get membership for org/membership context
    const membership = await MembershipsService.getById(agreement.membershipId, serviceClient);
    if (!membership) {
      return NextResponse.json({ error: "Membership not found" }, { status: 404 });
    }

    // A link issued to a sponsor: they sign on behalf of the member they pay
    // for. Only while they are still that member's payer.
    let signedByMemberId: string | null = null;
    let onBehalfOfName: string | undefined;
    if (link.signerMemberId && link.signerMemberId !== agreement.memberId) {
      if (membership.payerMemberId !== link.signerMemberId) {
        return NextResponse.json(
          { error: "This link is no longer valid. Please contact the organization for a new one." },
          { status: 403 }
        );
      }
      const beneficiary = await MembersService.getById(agreement.memberId, serviceClient);
      if (!beneficiary) {
        return NextResponse.json({ error: "Member not found" }, { status: 404 });
      }
      signedByMemberId = link.signerMemberId;
      onBehalfOfName = `${beneficiary.firstName} ${beneficiary.middleName ? `${beneficiary.middleName} ` : ""}${beneficiary.lastName}`;
    }

    // Stamp PDF with signature + audit data
    let stampedPdf: Uint8Array;
    try {
      stampedPdf = await stampAgreementPdf({
        agreement,
        member: {
          id: agreement.memberId,
          name: payload.signedName,
        },
        onBehalfOfName,
        signatureImageDataUrl: payload.signatureDataUrl,
        ipAddress: payload.ipAddress,
        userAgent: payload.userAgent,
        consentChecked: payload.consentChecked,
        signedAt: new Date().toISOString(),
        language: payload.language || "en",
      });
    } catch (stampError) {
      console.error("PDF stamping error:", stampError);
      throw new Error(`Failed to stamp PDF: ${stampError instanceof Error ? stampError.message : "Unknown error"}`);
    }

    // Upload stamped PDF
    let pdfUrl: string;
    let pdfHash: string;
    try {
      const uploadResult = await uploadSignedPdf(
        agreement.organizationId,
        agreement.id,
        stampedPdf
      );
      pdfUrl = uploadResult.url;
      pdfHash = uploadResult.hash;
    } catch (uploadError) {
      console.error("PDF upload error:", uploadError);
      throw new Error(`Failed to upload PDF: ${uploadError instanceof Error ? uploadError.message : "Unknown error"}`);
    }

    // Upload the signature image to Storage instead of persisting the ~43KB base64
    // data URI inline (keeps the agreements table small; mirrors the PDF pattern).
    // Best-effort: the signature is already baked into the stamped PDF above, so if
    // the upload fails we fall back to the inline data URI — signing never breaks.
    let signatureImageUrl = payload.signatureDataUrl;
    try {
      signatureImageUrl = await uploadSignatureImage(
        agreement.organizationId,
        agreement.id,
        payload.signatureDataUrl
      );
    } catch (sigError) {
      console.error("Signature image upload error (falling back to inline):", sigError);
    }

    // Update agreement record
    await AgreementsService.sign({
      agreementId: agreement.id,
      signedName: payload.signedName,
      signatureImageUrl,
      pdfUrl,
      ipAddress: payload.ipAddress,
      userAgent: payload.userAgent,
      consentChecked: payload.consentChecked,
      signedByMemberId,
    }, serviceClient);

    // Update membership: set agreementSignedAt and transition status
    // pending → current (if enrollment fee is also paid, onboarding complete)
    // pending stays pending if enrollment fee not yet paid
    const updateData: {
      id: string;
      agreementSignedAt: string;
      status?: "current";
      joinDate?: string;
    } = {
      id: membership.id,
      agreementSignedAt: new Date().toISOString(),
    };

    // If enrollment fee is paid AND a real payment has been made, member is fully onboarded
    // This is the official "join" moment: both agreement signed AND first payment completed
    // Note: check lastPaymentDate (not paidMonths) because paidMonths may include historical credit
    if (membership.enrollmentFeeStatus !== "unpaid" && membership.lastPaymentDate && membership.status === "pending") {
      updateData.status = "current";
      updateData.joinDate = new Date().toISOString().split("T")[0];
    }

    await MembershipsService.update(updateData, serviceClient);

    // Mark link as used
    await AgreementSigningLinksService.markUsed(link.id, serviceClient);

    // Create onboarding invite so it shows in Onboarding tab
    // Admin can then record payment using "Mark as Paid"
    try {
      // Check if onboarding invite already exists for this membership (pending or completed)
      const existingInvite = await OnboardingInvitesService.getActiveForMembership(membership.id, serviceClient);

      // Not for a member already on auto-pay (a sponsored member whose payer's
      // card is being charged): there is no offline payment to wait for.
      if (!existingInvite && !membership.autoPayEnabled) {
        const plan = await PlansService.getById(membership.planId, serviceClient);
        if (plan) {
          // Get dues amount based on billing frequency
          const pricing = plan.pricing as { monthly?: number; biannual?: number; annual?: number };
          let duesAmount = 0;
          switch (membership.billingFrequency) {
            case "monthly":
              duesAmount = pricing.monthly || 0;
              break;
            case "biannual":
              duesAmount = pricing.biannual || 0;
              break;
            case "annual":
              duesAmount = pricing.annual || 0;
              break;
            default:
              duesAmount = pricing.monthly || 0;
          }

          // Create onboarding invite (manual payment method since they'll pay offline)
          await OnboardingInvitesService.create({
            organizationId: agreement.organizationId,
            membershipId: membership.id,
            memberId: agreement.memberId,
            paymentMethod: "manual",
            enrollmentFeeAmount: membership.enrollmentFeeStatus !== "unpaid" ? 0 : (plan.enrollmentFee || 0),
            includesEnrollmentFee: membership.enrollmentFeeStatus === "unpaid" && (plan.enrollmentFee || 0) > 0,
            duesAmount,
            billingFrequency: membership.billingFrequency,
            sentAt: new Date().toISOString(),
          }, serviceClient);
        }
      }
    } catch (inviteError) {
      // Log but don't fail the signing - invite can be created manually
      console.error("Failed to create onboarding invite:", inviteError);
    }

    return NextResponse.json({
      success: true,
      pdfUrl,
      pdfHash,
    });
  } catch (error) {
    console.error("Agreement signing error:", error);
    const message = error instanceof Error ? error.message : "Failed to sign agreement";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
