import { resend, FROM_EMAIL, isEmailConfigured, getOrgEmailConfig } from "./resend";
import { renderSponsorshipApproved } from "@emails/templates/SponsorshipApproved";
import { EmailLogsService } from "@/lib/database/email-logs";
import { OrganizationsService } from "@/lib/database/organizations";
import { createServiceRoleClient } from "@/lib/supabase/server";

interface SendSponsorshipApprovedEmailParams {
  to: string;
  /** The sponsor. */
  recipientName: string;
  /** The sponsor's member id; the email is logged against them. */
  recipientMemberId: string;
  /** The member they now pay for. */
  memberName: string;
  organizationId: string;
  /** Regular dues per billing period, fees included, e.g. "253.66". */
  amount: string;
  chargedToday: boolean;
  /** "YYYY-MM-DD" */
  chargeDate: string;
  planName: string;
  billingFrequency: "monthly" | "biannual" | "annual";
  paymentMethodLabel: string;
  sponsorSigns: boolean;
  language: "en" | "fa";
}

interface SendSponsorshipApprovedEmailResult {
  success: boolean;
  emailLogId?: string;
  resendId?: string;
  error?: string;
}

/**
 * Tells a sponsor their request was approved and what their saved card is (or
 * will be) charged. Only for the card-on-file route: when a payment link is
 * needed instead, the payment-setup email carries the amounts.
 */
export async function sendSponsorshipApprovedEmail(
  params: SendSponsorshipApprovedEmailParams
): Promise<SendSponsorshipApprovedEmailResult> {
  const {
    to,
    recipientName,
    recipientMemberId,
    memberName,
    organizationId,
    amount,
    chargedToday,
    chargeDate,
    planName,
    billingFrequency,
    paymentMethodLabel,
    sponsorSigns,
    language,
  } = params;
  const serviceClient = createServiceRoleClient();

  const portalUrl = `${process.env.NEXT_PUBLIC_APP_URL}/portal/sponsored`;

  const org = await OrganizationsService.getById(organizationId, serviceClient);
  const orgName = org?.name ?? "Our Organization";

  const { subject, html, text } = await renderSponsorshipApproved({
    recipientName,
    memberName,
    amount,
    chargedToday,
    chargeDate,
    planName,
    billingFrequency,
    paymentMethodLabel,
    sponsorSigns,
    portalUrl,
    organizationName: orgName,
    language,
  });

  // Create email log entry (queued status)
  let emailLog;
  try {
    emailLog = await EmailLogsService.create({
      organizationId,
      memberId: recipientMemberId,
      memberName: recipientName,
      memberEmail: to,
      templateType: "sponsorship_approved",
      to,
      subject,
      bodyPreview: text.substring(0, 200),
      language,
      status: "queued",
    }, serviceClient);
  } catch (err) {
    console.error("Failed to create email log:", err);
  }

  // Check if email is configured
  if (!isEmailConfigured() || !resend) {
    console.warn("Email not configured - RESEND_API_KEY not set");

    if (emailLog) {
      await EmailLogsService.markFailed(
        emailLog.id,
        "Email not configured - RESEND_API_KEY not set",
        serviceClient
      );
    }

    if (process.env.NODE_ENV === "development") {
      return {
        success: true,
        emailLogId: emailLog?.id,
        resendId: "dev-mode-skipped",
      };
    }

    return {
      success: false,
      emailLogId: emailLog?.id,
      error: "Email not configured",
    };
  }

  try {
    const emailConfig = org
      ? getOrgEmailConfig({ name: org.name, slug: org.slug, email: org.email })
      : { from: FROM_EMAIL, replyTo: undefined };

    const { data, error } = await resend.emails.send({
      from: emailConfig.from,
      replyTo: emailConfig.replyTo,
      to,
      subject,
      html,
      text,
    });

    if (error) {
      if (emailLog) {
        await EmailLogsService.markFailed(emailLog.id, error.message, serviceClient);
      }

      return {
        success: false,
        emailLogId: emailLog?.id,
        error: error.message,
      };
    }

    if (emailLog && data?.id) {
      await EmailLogsService.markSent(emailLog.id, data.id, serviceClient);
    }

    return {
      success: true,
      emailLogId: emailLog?.id,
      resendId: data?.id,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Unknown error sending email";

    if (emailLog) {
      await EmailLogsService.markFailed(emailLog.id, errorMessage, serviceClient);
    }

    return {
      success: false,
      emailLogId: emailLog?.id,
      error: errorMessage,
    };
  }
}
