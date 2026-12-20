import { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { ArrowLeft } from "lucide-react";
import { loadSponsorForm } from "@/lib/sponsorship/portal";
import { MAX_PENDING_SPONSOR_REQUESTS } from "@/lib/sponsorship/request-rules";
import { SponsorForm } from "./SponsorForm";

export const metadata: Metadata = {
  title: "Sponsor a member",
};

export default async function SponsorMemberPage() {
  const headersList = await headers();
  const memberId = headersList.get("x-member-id");
  const organizationId = headersList.get("x-organization-id");
  if (!memberId || !organizationId) redirect("/portal/login");

  const data = await loadSponsorForm(memberId, organizationId);
  const problem = !data
    ? "Unable to load your membership. Please try again later."
    : data.blocker
      ? data.blocker
      : data.plans.length === 0
        ? `${data.organizationName} has no membership plans open right now. Please contact them.`
        : data.pendingCount >= MAX_PENDING_SPONSOR_REQUESTS
          ? `You already have ${data.pendingCount} requests waiting for ${data.organizationName}. Please wait for those to be reviewed first.`
          : null;

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/portal/sponsored"
          className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="mr-1 h-4 w-4" />
          Sponsored
        </Link>
        <h1 className="text-2xl font-bold mt-2">Sponsor a member</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Add someone whose membership you will pay for. {data?.organizationName ?? "The masjid"} reviews every request
          before billing begins.
        </p>
      </div>

      {problem || !data ? (
        <Card className="border-amber-200 bg-amber-50">
          <CardContent className="p-4 text-sm text-amber-800">{problem}</CardContent>
        </Card>
      ) : (
        <SponsorForm
          organizationName={data.organizationName}
          plans={data.plans}
          defaultFrequency={data.defaultFrequency}
          cardLabel={data.cardLabel}
          today={data.today}
        />
      )}
    </div>
  );
}
