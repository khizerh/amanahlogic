"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "sonner";
import { formatPhoneNumber } from "@/lib/utils";
import { PAYER_RELATIONSHIP_LABELS } from "@/lib/billing/platform-fee";
import type { ReturningApplicationWithPlan } from "@/lib/types";
import type { SponsoredApprovalPreview, SponsoredApprovalResult } from "@/lib/sponsorship/approve-request";

interface SponsoredReviewProps {
  app: ReturningApplicationWithPlan;
  /** Close the sheet and reload the list. */
  onDone: () => void;
  onDelete: () => void;
  busy: boolean;
}

const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const longDate = (ymd: string) =>
  new Date(`${ymd.slice(0, 10)}T12:00:00`).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });

const FREQUENCY: Record<string, string> = {
  monthly: "every month",
  biannual: "every 6 months",
  annual: "every year",
};

/**
 * Review sheet body for a request a member made to sponsor someone.
 * The "On approval" box is computed by the server from the same function the
 * approval runs, for the values currently in the form.
 */
export function SponsoredReview({ app, onDone, onDelete, busy }: SponsoredReviewProps) {
  const pending = app.status === "pending";
  const [paidThrough, setPaidThrough] = useState(app.paidThrough ?? "");
  const [paidMonths, setPaidMonths] = useState(app.paidMonths);
  const [waiveFee, setWaiveFee] = useState(app.enrollmentFeeStatus === "waived");
  const [preview, setPreview] = useState<SponsoredApprovalPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(pending);
  const [isApproving, setIsApproving] = useState(false);
  const requestNo = useRef(0);

  const feeStatus = waiveFee ? "waived" : "unpaid";

  useEffect(() => {
    if (!pending) return;
    const mine = ++requestNo.current;
    setLoadingPreview(true);
    // Wait for typing to settle: a half-typed date is not worth a request.
    const timer = setTimeout(async () => {
      try {
        const query = new URLSearchParams({ paidThrough, enrollmentFeeStatus: feeStatus });
        const res = await fetch(`/api/returning-applications/${app.id}/sponsor-preview?${query}`);
        const body = await res.json();
        if (mine !== requestNo.current) return;
        if (!res.ok) {
          setPreview(null);
          setPreviewError(body.error || "Could not load what approval will do.");
        } else {
          setPreview(body.preview);
          setPreviewError(null);
        }
      } catch {
        if (mine !== requestNo.current) return;
        setPreview(null);
        setPreviewError("Could not load what approval will do.");
      } finally {
        if (mine === requestNo.current) setLoadingPreview(false);
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [app.id, pending, paidThrough, feeStatus]);

  const handleApprove = useCallback(async () => {
    setIsApproving(true);
    try {
      const putRes = await fetch(`/api/returning-applications/${app.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paidMonths, enrollmentFeeStatus: feeStatus, paidThrough: paidThrough || null }),
      });
      if (!putRes.ok) {
        const body = await putRes.json();
        throw new Error(body.error || "Failed to save changes");
      }

      const res = await fetch(`/api/returning-applications/${app.id}/approve`, { method: "POST" });
      const body = await res.json();
      if (res.status === 409) {
        toast.error(body.error || "Request already processed");
        onDone();
        return;
      }
      if (!res.ok) throw new Error(body.error || "Failed to approve");

      const result = body.sponsored as SponsoredApprovalResult;
      const what = result.autoPayStarted
        ? "Member created and auto-pay started on the sponsor's card."
        : result.paymentLinkSent
          ? "Member created. The sponsor was emailed a payment link."
          : "Member created.";
      if (result.warnings.length > 0) {
        toast.warning("Approved, with something to finish", {
          description: `${what} ${result.warnings.join(" ")}`,
          duration: 20000,
        });
      } else {
        toast.success("Request approved", { description: what });
      }
      onDone();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to approve");
    } finally {
      setIsApproving(false);
    }
  }, [app.id, paidMonths, feeStatus, paidThrough, onDone]);

  const relationship = app.payerRelationship ? PAYER_RELATIONSHIP_LABELS[app.payerRelationship] : null;
  const plan = preview?.plan;
  const canApprove = !!plan && plan.ok && !loadingPreview && !isApproving && !busy;

  return (
    <div className="mt-6 space-y-6">
      {/* Who is asking */}
      <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">
        {preview ? (
          <>
            <Link href={`/members/${preview.sponsor.id}`} className="font-medium underline underline-offset-2">
              {preview.sponsor.name}
            </Link>{" "}
            is asking to sponsor {app.firstName} {app.lastName}
            {relationship ? ` (their ${relationship.toLowerCase()})` : ""}.
          </>
        ) : (
          <>A member is asking to sponsor {app.firstName} {app.lastName}.</>
        )}
      </div>

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Member</h3>
        <div className="grid grid-cols-2 gap-y-2 text-sm">
          <span className="text-muted-foreground">Date of birth</span>
          <span className="font-medium text-right">{app.dateOfBirth ? longDate(app.dateOfBirth) : "-"}</span>
          <span className="text-muted-foreground">Phone</span>
          <span className="font-medium text-right">{formatPhoneNumber(app.phone)}</span>
          <span className="text-muted-foreground">Email</span>
          <span className="font-medium text-right break-all">{app.email || "None"}</span>
          <span className="text-muted-foreground">Plan</span>
          <span className="text-right">
            <Badge variant="info">{app.plan.name}</Badge>
          </span>
          <span className="text-muted-foreground">Billing</span>
          <span className="font-medium text-right capitalize">{app.billingFrequency}</span>
        </div>
      </div>

      {preview && (
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Sponsor</h3>
          <div className="grid grid-cols-2 gap-y-2 text-sm">
            <span className="text-muted-foreground">Email</span>
            <span className="font-medium text-right break-all">{preview.sponsor.email || "None"}</span>
            <span className="text-muted-foreground">Card on file</span>
            <span className="font-medium text-right">{preview.sponsor.cardLabel || "None"}</span>
          </div>
        </div>
      )}

      {app.sponsorNote && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">Note from sponsor</h3>
          <p className="text-sm whitespace-pre-wrap">{app.sponsorNote}</p>
        </div>
      )}

      {preview && preview.possibleDuplicates.length > 0 && pending && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 space-y-1">
          <p className="font-medium">A member with this name is already on file</p>
          {preview.possibleDuplicates.map((d) => (
            <p key={d.memberId}>
              <Link href={`/members/${d.memberId}`} target="_blank" className="underline underline-offset-2">
                {d.name}
              </Link>
            </p>
          ))}
          <p>
            Approving creates a new member. If this is the same person, delete this request and use Assign Payer on
            their page instead.
          </p>
        </div>
      )}

      <div className="border-t" />

      {pending ? (
        <>
          <div className="space-y-4">
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">
              Verify against your records
            </h3>

            <div className="space-y-1.5">
              <Label htmlFor="paidThrough">Dues paid through</Label>
              <Input
                id="paidThrough"
                type="date"
                value={paidThrough}
                onChange={(e) => setPaidThrough(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Leave blank for someone who has never paid. Billing starts the day after this date.
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="sponsoredPaidMonths">Months already paid</Label>
              <Input
                id="sponsoredPaidMonths"
                type="number"
                min={0}
                max={720}
                value={paidMonths}
                onChange={(e) => setPaidMonths(Math.max(0, Math.min(720, parseInt(e.target.value) || 0)))}
              />
              <p className="text-xs text-muted-foreground">Counts toward the 60 months needed for eligibility.</p>
            </div>

            <div className="flex items-start gap-2">
              <Checkbox
                id="sponsoredWaiveFee"
                checked={waiveFee}
                onCheckedChange={(checked) => setWaiveFee(checked === true)}
                className="mt-0.5"
              />
              <div>
                <Label htmlFor="sponsoredWaiveFee" className="text-sm font-normal cursor-pointer">
                  Waive enrollment fee ({usd(Math.round((app.plan.enrollmentFee || 0) * 100))})
                </Label>
                <p className="text-xs text-muted-foreground">
                  Check for returning members. Leave unchecked for new members.
                </p>
              </div>
            </div>
          </div>

          {/* What approving does */}
          <div className="rounded-md border px-3 py-3 text-sm space-y-2">
            <p className="font-semibold">On approval</p>
            {loadingPreview && !preview && <p className="text-muted-foreground">Working it out...</p>}
            {previewError && <p className="text-destructive">{previewError}</p>}
            {plan && !plan.ok && <p className="text-destructive">{plan.error}</p>}
            {plan && plan.ok && preview && (
              <div className={loadingPreview ? "opacity-50 space-y-2" : "space-y-2"}>
                {plan.route === "card_on_file" ? (
                  plan.firstChargeOn ? (
                    <p>
                      Nothing is charged today. The sponsor&apos;s card ({preview.sponsor.cardLabel}) is charged{" "}
                      <strong>{usd(plan.duesChargeCents)}</strong> on <strong>{longDate(plan.firstChargeOn)}</strong>,
                      then {FREQUENCY[plan.billingFrequency]}.
                    </p>
                  ) : (
                    <p>
                      The sponsor&apos;s card ({preview.sponsor.cardLabel}) is charged{" "}
                      <strong>{usd(plan.duesChargeCents)}</strong> <strong>right away</strong>, then{" "}
                      {FREQUENCY[plan.billingFrequency]}.
                    </p>
                  )
                ) : (
                  <>
                    <p>
                      Nothing is charged automatically. {preview.sponsor.name} is emailed a payment link
                      {plan.dueNowCents > 0 ? (
                        <>
                          {" "}
                          for <strong>{usd(plan.dueNowCents)}</strong>
                        </>
                      ) : (
                        " to save a card"
                      )}
                      {plan.linkReason === "no_card" && " (they have no card on file)"}.
                    </p>
                    <ul className="list-disc pl-5 space-y-0.5 text-muted-foreground">
                      {plan.enrollmentFeeChargeCents > 0 && (
                        <li>Enrollment fee: {usd(plan.enrollmentFeeChargeCents)}</li>
                      )}
                      {plan.arrears.arrearsMonths > 0 && (
                        <li>
                          Past dues: {plan.arrears.arrearsMonths} month{plan.arrears.arrearsMonths === 1 ? "" : "s"} (
                          {plan.arrears.periodLabel}), {usd(plan.arrears.chargeAmountCents)}
                        </li>
                      )}
                      <li>
                        Regular dues: {usd(plan.duesChargeCents)} {FREQUENCY[plan.billingFrequency]},{" "}
                        {plan.firstChargeOn ? `starting ${longDate(plan.firstChargeOn)}` : "starting when they pay"}
                      </li>
                    </ul>
                  </>
                )}
                <p className="text-muted-foreground">
                  {preview.agreementGoesTo === "member"
                    ? `The agreement is emailed to ${app.firstName} to sign.`
                    : preview.agreementGoesTo === "sponsor"
                      ? `The agreement is emailed to the sponsor to sign on ${app.firstName}'s behalf.`
                      : "Nobody has an email for the agreement; it will need to be signed on paper."}{" "}
                  {preview.invitesMember
                    ? `${app.firstName} gets a portal invite at ${app.email}.`
                    : preview.emailInUse
                      ? `${app.email} already belongs to another member, so no login is created.`
                      : "No login is created for them."}
                </p>
              </div>
            )}
          </div>

          <p className="text-xs text-muted-foreground">
            The plan and billing cannot be changed here. If something is wrong, delete this request and ask the sponsor
            to submit it again.
          </p>

          <div className="flex items-center gap-3 pb-4">
            <Button className="flex-1" onClick={handleApprove} disabled={!canApprove}>
              {isApproving ? "Approving..." : "Approve"}
            </Button>
            <Button
              variant="outline"
              className="text-destructive border-destructive/50 hover:bg-destructive/10"
              onClick={onDelete}
              disabled={isApproving || busy}
            >
              Delete
            </Button>
          </div>
        </>
      ) : (
        <div className="space-y-2 text-sm pb-4">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Dues paid through</span>
            <span className="font-medium">{app.paidThrough ? longDate(app.paidThrough) : "-"}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Months already paid</span>
            <span className="font-medium">{app.paidMonths}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Enrollment fee</span>
            <span className="font-medium capitalize">{app.enrollmentFeeStatus}</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Status</span>
            <Badge variant={app.status === "approved" ? "success" : "error"}>
              {app.status === "approved" ? "Approved" : "Deleted"}
            </Badge>
          </div>
          {app.status === "approved" && app.memberId && (
            <Link href={`/members/${app.memberId}`} className="inline-block pt-2 underline underline-offset-2">
              Open member page
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
