import { notFound } from "next/navigation";
import { AgreementSigningLinksService } from "@/lib/database/agreement-links";
import { AgreementsService } from "@/lib/database/agreements";
import { MembersService } from "@/lib/database/members";
import { MembershipsService } from "@/lib/database/memberships";
import {
  AgreementTemplatesService,
  resolveTemplateUrl,
} from "@/lib/database/agreement-templates";
import { createServiceRoleClient } from "@/lib/supabase/server";
import SignClient from "./sign-client";

interface SignPageProps {
  params: Promise<{ token: string }>;
}

export default async function SignPage({ params }: SignPageProps) {
  const { token } = await params;
  const serviceClient = createServiceRoleClient();

  const link = await AgreementSigningLinksService.getActiveByToken(token);
  if (!link) {
    // Check if the link exists but was already used
    const usedLink = await AgreementSigningLinksService.getByToken(token);
    if (usedLink?.usedAt) {
      return (
        <div className="min-h-screen bg-gradient-to-b from-emerald-900 via-slate-950 to-black text-white flex items-center justify-center px-4 py-12">
          <div className="w-full max-w-xl bg-slate-900/70 border border-slate-800 rounded-xl shadow-2xl backdrop-blur-md p-8 text-center space-y-4">
            <div className="text-5xl">✅</div>
            <h1 className="text-2xl font-semibold">Agreement Already Signed</h1>
            <p className="text-slate-300">
              This agreement has already been signed. No further action is needed.
            </p>
          </div>
        </div>
      );
    }
    notFound();
  }

  const agreement = await AgreementsService.getById(link.agreementId, serviceClient);
  if (!agreement) {
    notFound();
  }

  const member = await MembersService.getById(agreement.memberId, serviceClient);
  if (!member) {
    notFound();
  }

  // Signed through another link (the member's own, or their sponsor's).
  if (agreement.signedAt) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-emerald-900 via-slate-950 to-black text-white flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-xl bg-slate-900/70 border border-slate-800 rounded-xl shadow-2xl backdrop-blur-md p-8 text-center space-y-4">
          <div className="text-5xl">✅</div>
          <h1 className="text-2xl font-semibold">Agreement Already Signed</h1>
          <p className="text-slate-300">
            This agreement has already been signed. No further action is needed.
          </p>
        </div>
      </div>
    );
  }

  const fullName = (m: { firstName: string; middleName?: string | null; lastName: string }) =>
    `${m.firstName} ${m.middleName ? `${m.middleName} ` : ""}${m.lastName}`;

  // A link issued to a sponsor: they sign on behalf of the member they pay for.
  let signerName = fullName(member);
  let onBehalfOfName: string | undefined;
  if (link.signerMemberId && link.signerMemberId !== member.id) {
    const [signer, membership] = await Promise.all([
      MembersService.getById(link.signerMemberId, serviceClient),
      MembershipsService.getById(agreement.membershipId, serviceClient),
    ]);
    if (!signer || !membership || membership.payerMemberId !== signer.id) {
      return (
        <div className="min-h-screen bg-gradient-to-b from-slate-900 via-slate-950 to-black text-white flex items-center justify-center px-4 py-12">
          <div className="w-full max-w-xl bg-slate-900/70 border border-slate-800 rounded-xl shadow-2xl backdrop-blur-md p-8 text-center space-y-4">
            <h1 className="text-2xl font-semibold">This link is no longer valid</h1>
            <p className="text-slate-300">
              This agreement was sent to you as the payer for {fullName(member)}, and that has since changed.
              Please contact the organization if you still need to sign.
            </p>
          </div>
        </div>
      );
    }
    signerName = fullName(signer);
    onBehalfOfName = fullName(member);
  }

  // Try to resolve template from DB; fall back to static mapping
  const language = agreement.templateVersion.includes("fa") ? "fa" : "en";
  let pdfPath: string | null = null;

  const template = await AgreementTemplatesService.getByVersion(
    agreement.organizationId,
    agreement.templateVersion,
    serviceClient
  );

  if (template) {
    try {
      pdfPath = await resolveTemplateUrl(template.storagePath, serviceClient);
    } catch {
      // Storage file missing — fall through to static fallback
    }
  }

  if (!pdfPath) {
    const fallback =
      language === "fa" ? "/Masjid Muhajireen Bylaws 2 (Dari).pdf" : "/Masjid Muhajireen Agreement.pdf";
    pdfPath = fallback;
  }

  return (
    <SignClient
      token={token}
      memberName={signerName}
      onBehalfOfName={onBehalfOfName}
      organizationId={agreement.organizationId}
      templateVersion={agreement.templateVersion}
      language={language}
      pdfPath={pdfPath}
    />
  );
}
