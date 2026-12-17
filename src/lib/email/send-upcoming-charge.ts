import { resend, FROM_EMAIL, isEmailConfigured, getOrgEmailConfig } from "./resend";
import { renderUpcomingCharge } from "@emails/templates/UpcomingCharge";
import { EmailLogsService } from "@/lib/database/email-logs";
import { OrganizationsService } from "@/lib/database/organizations";
import { createServiceRoleClient } from "@/lib/supabase/server";

interface SendUpcomingChargeEmailParams {
  to: string;
  /** Whoever's card is charged. */
  recipientName: string;
  /** The member whose dues these are; the email is logged against them. */
  memberId: string;
  memberName: string;
  /** Set when the recipient pays for someone else. */
  payingForName?: string;
  organizationId: string;
  amount: string;
  /** "YYYY-MM-DD" */
  chargeDate: string;
  planName: string;
  billingFrequency: "monthly" | "biannual" | "annual";
  paymentMethodLabel: string;
  language: "en" | "fa";
}

interface SendUpcomingChargeEmailResult {
  success: boolean;
  emailLogId?: string;
  resendId?: string;
  error?: string;
}

/**
 * Heads-up to the card holder a few days before an automatic charge.
 */
export async function sendUpcomingChargeEmail(
  params: SendUpcomingChargeEmailParams
): Promise<SendUpcomingChargeEmailResult> {
  const {
    to,
    recipientName,
    memberId,
    memberName,
    payingForName,
    organizationId,
    amount,
    chargeDate,
    planName,
    billingFrequency,
    paymentMethodLabel,
    language,
  } = params;
  const serviceClient = createServiceRoleClient();

  const portalUrl = `${process.env.NEXT_PUBLIC_APP_URL}/portal`;

  const org = await OrganizationsService.getById(organizationId, serviceClient);
  const orgName = org?.name ?? "Our Organization";

  const { subject, html, text } = await renderUpcomingCharge({
    recipientName,
    payingForName,
    amount,
    chargeDate,
    planName,
    billingFrequency,
    paymentMethodLabel,
    portalUrl,
    organizationName: orgName,
    language,
  });

  // Create email log entry (queued status)
  let emailLog;
  try {
    emailLog = await EmailLogsService.create({
      organizationId,
      memberId,
      memberName,
      memberEmail: to,
      templateType: "upcoming_charge",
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
