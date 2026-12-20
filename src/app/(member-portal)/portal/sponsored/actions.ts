"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import {
  submitSponsorRequest,
  createSponsoredSetupUrl,
  type SubmitSponsorRequestResult,
} from "@/lib/sponsorship/portal";
import type { SponsorRequestForm } from "@/lib/sponsorship/request-rules";

/**
 * Who is logged in, from the headers the middleware sets after checking the
 * session. Never from the form: a member can only act as themselves.
 */
async function getMemberContext(): Promise<{ memberId: string; organizationId: string } | null> {
  const headersList = await headers();
  const memberId = headersList.get("x-member-id");
  const organizationId = headersList.get("x-organization-id");
  if (!memberId || !organizationId) return null;
  return { memberId, organizationId };
}

/** Ask the masjid to add someone this member will pay for. Charges nothing. */
export async function sendSponsorRequest(form: SponsorRequestForm): Promise<SubmitSponsorRequestResult> {
  try {
    const context = await getMemberContext();
    if (!context) return { ok: false, error: "Please log in again." };

    // Only the fields the form has; anything else a caller adds is dropped.
    const result = await submitSponsorRequest(context.memberId, context.organizationId, {
      firstName: String(form?.firstName ?? ""),
      middleName: String(form?.middleName ?? ""),
      lastName: String(form?.lastName ?? ""),
      dateOfBirth: String(form?.dateOfBirth ?? ""),
      relationship: String(form?.relationship ?? ""),
      phone: String(form?.phone ?? ""),
      planId: String(form?.planId ?? ""),
      billingFrequency: String(form?.billingFrequency ?? ""),
      email: String(form?.email ?? ""),
      note: String(form?.note ?? ""),
    });
    if (result.ok) revalidatePath("/portal/sponsored");
    return result;
  } catch (error) {
    console.error("Error submitting sponsor request:", error);
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}

/** Payment link for a member this sponsor pays for whose auto-pay is not running yet. */
export async function getSponsoredSetupUrl(
  membershipId: string
): Promise<{ success: boolean; url?: string; error?: string }> {
  try {
    const context = await getMemberContext();
    if (!context) return { success: false, error: "Not authenticated" };
    if (typeof membershipId !== "string" || !membershipId) {
      return { success: false, error: "Membership not found" };
    }
    const result = await createSponsoredSetupUrl(context.memberId, context.organizationId, membershipId);
    return result.ok ? { success: true, url: result.url } : { success: false, error: result.error };
  } catch (error) {
    console.error("Error creating sponsored payment link:", error);
    return { success: false, error: "Failed to start payment setup" };
  }
}
