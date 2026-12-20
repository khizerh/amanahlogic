/**
 * Issues a single-use agreement signing link.
 *
 * One place for it because three callers need the same rules: the admin's
 * "send agreement", the sponsor signing from their portal, and the reminder
 * that goes to a sponsor when the member has no email.
 *
 * A link can be issued to the member, or to their sponsor (payer) to sign on
 * the member's behalf. A sponsor's link carries who it was issued to, so the
 * signing page and the stored record say who actually signed.
 */

import { randomUUID } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { AgreementsService } from "@/lib/database/agreements";
import { AgreementSigningLinksService } from "@/lib/database/agreement-links";
import { AgreementTemplatesService } from "@/lib/database/agreement-templates";
import type { Agreement } from "@/lib/types";

/** Links stay valid until used. */
export const SIGNING_LINK_NEVER_EXPIRES = "2099-12-31T23:59:59Z";

export function appBaseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000";
}

export interface IssuedSigningLink {
  agreement: Agreement;
  token: string;
  /** Absolute URL, for emails. */
  signUrl: string;
  /** Site-relative path, for in-app navigation. */
  signPath: string;
  expiresAt: string;
}

export async function issueAgreementSigningLink(params: {
  organizationId: string;
  membershipId: string;
  /** The member the agreement is for. */
  memberId: string;
  /** Language of the document the signer will read. */
  language: "en" | "fa";
  /** Sponsor signing on the member's behalf. Omit when the member signs. */
  signerMemberId?: string | null;
  /** Used only when the organization has no active template for the language. */
  fallbackTemplateVersion?: string;
  /**
   * Switch an unsigned agreement that already exists to the active template in
   * `language`. Wanted when the signer is not the member (a sponsor reads it in
   * their own language) or the member's language changed since it was created.
   */
  alignTemplateToLanguage?: boolean;
  client?: SupabaseClient;
}): Promise<IssuedSigningLink> {
  const { organizationId, membershipId, memberId, language, client } = params;

  const activeTemplate = await AgreementTemplatesService.getActiveByLanguage(organizationId, language, client);
  const templateVersion =
    activeTemplate?.version ?? params.fallbackTemplateVersion ?? (language === "fa" ? "v1-fa" : "v1-en");

  // One unsigned agreement per member: reuse it, so a resend never leaves two.
  let agreement = await AgreementsService.getUnsignedByMember(memberId, organizationId, client);
  if (!agreement) {
    agreement = await AgreementsService.create(
      {
        organizationId,
        membershipId,
        memberId,
        templateVersion,
        sentAt: new Date().toISOString(),
      },
      client
    );
  } else if (params.alignTemplateToLanguage && activeTemplate && agreement.templateVersion !== activeTemplate.version) {
    await AgreementsService.updateTemplateVersion(agreement.id, activeTemplate.version, client);
    agreement = { ...agreement, templateVersion: activeTemplate.version };
  }

  // Older links stop working so only the newest one can be used.
  await AgreementSigningLinksService.invalidateByAgreementId(agreement.id, client);
  const token = randomUUID();
  await AgreementSigningLinksService.create(
    {
      agreementId: agreement.id,
      token,
      expiresAt: SIGNING_LINK_NEVER_EXPIRES,
      signerMemberId: params.signerMemberId ?? null,
    },
    client
  );

  const signPath = `/sign/${token}`;
  return {
    agreement,
    token,
    signUrl: `${appBaseUrl()}${signPath}`,
    signPath,
    expiresAt: SIGNING_LINK_NEVER_EXPIRES,
  };
}
