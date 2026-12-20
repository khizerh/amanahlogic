import { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AlertTriangle, Clock, Plus, Users } from "lucide-react";
import { loadSponsoredPage } from "@/lib/sponsorship/portal";
import { SPONSOR_RELATIONSHIP_LABELS } from "@/lib/sponsorship/request-rules";
import { PAYER_RELATIONSHIP_LABELS } from "@/lib/billing/platform-fee";
import { SponsorSignButton } from "../SponsorSignButton";
import { SponsoredPayButton } from "./SponsoredPayButton";

export const metadata: Metadata = {
  title: "Sponsored",
};

const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Calendar dates ("YYYY-MM-DD") are shown as written, with no timezone shift. */
function calendarDate(ymd: string): string {
  const [y, m, d] = ymd.slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

const FREQUENCY: Record<string, string> = {
  monthly: "every month",
  biannual: "every 6 months",
  annual: "every year",
};

function statusBadge(status: string) {
  switch (status) {
    case "current":
      return <Badge className="bg-green-100 text-green-800">Active</Badge>;
    case "lapsed":
      return <Badge className="bg-yellow-100 text-yellow-800">Lapsed</Badge>;
    case "pending":
      return <Badge className="bg-gray-100 text-gray-800">Getting started</Badge>;
    default:
      return <Badge variant="outline">{status}</Badge>;
  }
}

export default async function SponsoredPage() {
  const headersList = await headers();
  const memberId = headersList.get("x-member-id");
  const organizationId = headersList.get("x-organization-id");
  if (!memberId || !organizationId) redirect("/portal/login");

  const data = await loadSponsoredPage(memberId, organizationId);
  if (!data) {
    return (
      <Card className="border-red-200 bg-red-50">
        <CardContent className="p-6 flex items-start gap-3">
          <AlertTriangle className="w-6 h-6 text-red-600 flex-shrink-0 mt-0.5" />
          <p className="text-red-700">Unable to load your membership. Please try again later.</p>
        </CardContent>
      </Card>
    );
  }

  const { members, requests, nextCharge, blocker, organizationName } = data;
  const pending = requests.filter((r) => r.status === "pending");
  const declined = requests.filter((r) => r.status === "rejected");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Sponsored</h1>
          <p className="text-sm text-muted-foreground mt-1">
            Anyone whose membership you pay for: parents, children, relatives or friends.
          </p>
        </div>
        {!blocker && (
          <Button asChild>
            <Link href="/portal/sponsored/new">
              <Plus className="mr-2 h-4 w-4" />
              Sponsor a member
            </Link>
          </Button>
        )}
      </div>

      {blocker && (
        <Card className="border-amber-200 bg-amber-50">
          <CardContent className="p-4 text-sm text-amber-800">{blocker}</CardContent>
        </Card>
      )}

      {members.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Card>
            <CardContent className="p-4">
              <p className="text-sm text-muted-foreground">You pay for</p>
              <p className="text-2xl font-semibold mt-1">
                {members.length} member{members.length === 1 ? "" : "s"}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <p className="text-sm text-muted-foreground">Next sponsored payment</p>
              {nextCharge ? (
                <>
                  <p className="text-2xl font-semibold mt-1">{calendarDate(nextCharge.on)}</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {usd(nextCharge.cents)} for {nextCharge.name}
                  </p>
                </>
              ) : (
                <p className="text-2xl font-semibold mt-1">None scheduled</p>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {pending.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
            Waiting for {organizationName}
          </h2>
          {pending.map((r) => (
            <Card key={r.id} className="border-dashed">
              <CardContent className="p-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">{r.name}</p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {r.relationship ? `${SPONSOR_RELATIONSHIP_LABELS[r.relationship]} · ` : ""}
                    {r.planName} · sent{" "}
                    {new Date(r.submittedAt).toLocaleDateString("en-US", {
                      month: "long",
                      day: "numeric",
                      timeZone: data.timezone,
                    })}
                  </p>
                </div>
                <Badge className="bg-amber-100 text-amber-800">
                  <Clock className="mr-1 h-3 w-3" />
                  In review
                </Badge>
              </CardContent>
            </Card>
          ))}
          <p className="text-xs text-muted-foreground">Nothing is charged until the masjid approves.</p>
        </div>
      )}

      {members.length > 0 ? (
        <div className="space-y-3">
          {(pending.length > 0 || declined.length > 0) && (
            <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Members</h2>
          )}
          {members.map((m) => (
            <Card key={m.membershipId}>
              <CardContent className="p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium">{m.name}</p>
                    <p className="text-xs text-muted-foreground mt-1">
                      {m.relationship ? `${PAYER_RELATIONSHIP_LABELS[m.relationship]} · ` : ""}
                      {m.planName}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {statusBadge(m.status)}
                    <Badge variant="outline">{m.managedByYou ? "Managed by you" : "Paid by you"}</Badge>
                  </div>
                </div>

                <div className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                  <div className="flex justify-between sm:block">
                    <span className="text-muted-foreground">Paid through </span>
                    <span className="font-medium">{m.paidThrough ? calendarDate(m.paidThrough) : "Not yet paid"}</span>
                  </div>
                  <div className="flex justify-between sm:block">
                    <span className="text-muted-foreground">{m.autoPayOn ? "Next charge " : "Dues "}</span>
                    <span className="font-medium">
                      {m.autoPayOn && m.nextChargeOn
                        ? `${calendarDate(m.nextChargeOn)} · ${usd(m.chargeCents)}`
                        : `${usd(m.chargeCents)} ${FREQUENCY[m.billingFrequency]}`}
                    </span>
                  </div>
                </div>

                {m.needsPayment && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-amber-50 px-3 py-2">
                    <p className="text-sm text-amber-800">
                      Payment for {m.firstName} is not set up yet. You will see the total before anything is charged.
                    </p>
                    <SponsoredPayButton membershipId={m.membershipId} />
                  </div>
                )}
                {m.needsSignature && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-amber-50 px-3 py-2">
                    <p className="text-sm text-amber-800">
                      The membership agreement for {m.firstName} has not been signed. As the payer, you can sign it on
                      their behalf.
                    </p>
                    <SponsorSignButton membershipId={m.membershipId} memberFirstName={m.firstName} />
                  </div>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      ) : (
        pending.length === 0 && (
          <Card>
            <CardContent className="p-8 text-center space-y-2">
              <Users className="mx-auto h-8 w-8 text-muted-foreground" />
              <p className="font-medium">You do not sponsor anyone yet</p>
              <p className="text-sm text-muted-foreground">
                You can pay for a parent, a child, a relative or a friend. The masjid reviews each request before
                anything is charged.
              </p>
            </CardContent>
          </Card>
        )
      )}

      {declined.length > 0 && (
        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Not approved</h2>
          {declined.map((r) => (
            <Card key={r.id} className="border-dashed">
              <CardContent className="p-4">
                <p className="font-medium">{r.name}</p>
                <p className="text-xs text-muted-foreground mt-1">
                  This request was not approved. Please contact {organizationName} if you have questions.
                </p>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {members.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Each member is charged on their own due date, to your card on file. &quot;Managed by you&quot; means the
          member has no login of their own. To stop paying for someone or change their plan, contact {organizationName}.
        </p>
      )}
    </div>
  );
}
