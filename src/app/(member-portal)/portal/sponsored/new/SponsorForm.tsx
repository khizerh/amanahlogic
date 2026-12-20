"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CheckCircle2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { formatPhoneNumber } from "@/lib/utils";
import { PAYER_RELATIONSHIPS, type PayerRelationship } from "@/lib/billing/platform-fee";
import {
  checkSponsorRequest,
  MAX_NOTE_LENGTH,
  SPONSOR_RELATIONSHIP_LABELS,
  type SponsorRequestErrors,
  type SponsorRequestForm,
} from "@/lib/sponsorship/request-rules";
import type { SponsorFormPlan } from "@/lib/sponsorship/portal";
import type { BillingFrequency } from "@/lib/types";
import { sendSponsorRequest } from "../actions";

interface SponsorFormProps {
  organizationName: string;
  plans: SponsorFormPlan[];
  defaultFrequency: BillingFrequency;
  cardLabel: string | null;
  /** Today in the organization's timezone, "YYYY-MM-DD". */
  today: string;
}

const FREQUENCY_LABEL: Record<BillingFrequency, string> = {
  monthly: "Every month",
  biannual: "Every 6 months",
  annual: "Every year",
};
const FREQUENCY_PHRASE: Record<BillingFrequency, string> = {
  monthly: "every month",
  biannual: "every 6 months",
  annual: "every year",
};

const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const EMPTY: SponsorRequestForm = {
  firstName: "",
  middleName: "",
  lastName: "",
  dateOfBirth: "",
  relationship: "",
  phone: "",
  planId: "",
  billingFrequency: "",
  email: "",
  note: "",
};

export function SponsorForm({ organizationName, plans, defaultFrequency, cardLabel, today }: SponsorFormProps) {
  const firstPlan = plans.length === 1 ? plans[0] : null;
  const initial: SponsorRequestForm = {
    ...EMPTY,
    planId: firstPlan?.id ?? "",
    billingFrequency: firstPlan
      ? firstPlan.charge[defaultFrequency]
        ? defaultFrequency
        : (Object.keys(firstPlan.charge)[0] ?? "")
      : "",
  };
  const [form, setForm] = useState<SponsorRequestForm>(initial);
  const [errors, setErrors] = useState<SponsorRequestErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [sentFor, setSentFor] = useState<string | null>(null);

  const plan = useMemo(() => plans.find((p) => p.id === form.planId) ?? null, [plans, form.planId]);
  const frequencies = plan ? (Object.keys(plan.charge) as BillingFrequency[]) : [];
  const frequency = (frequencies as string[]).includes(form.billingFrequency)
    ? (form.billingFrequency as BillingFrequency)
    : null;
  const relationship = (PAYER_RELATIONSHIPS as readonly string[]).includes(form.relationship)
    ? (form.relationship as PayerRelationship)
    : null;
  const duesCents = plan && frequency ? plan.charge[frequency]?.[relationship ?? "other"] ?? null : null;

  const set = (field: keyof SponsorRequestForm, value: string) => {
    setForm((f) => ({ ...f, [field]: value }));
    if (errors[field]) setErrors((e) => ({ ...e, [field]: undefined }));
  };

  const choosePlan = (planId: string) => {
    const next = plans.find((p) => p.id === planId);
    const offered = next ? (Object.keys(next.charge) as BillingFrequency[]) : [];
    // Keep the chosen schedule when the new plan offers it; otherwise fall back.
    const keep = (offered as string[]).includes(form.billingFrequency)
      ? form.billingFrequency
      : offered.includes(defaultFrequency)
        ? defaultFrequency
        : (offered[0] ?? "");
    setForm((f) => ({ ...f, planId, billingFrequency: keep }));
    setErrors((e) => ({ ...e, planId: undefined, billingFrequency: undefined }));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting) return;

    const checked = checkSponsorRequest(form, today);
    if (!checked.ok) {
      setErrors(checked.errors);
      toast.error("Please fix the highlighted fields.");
      return;
    }

    setSubmitting(true);
    try {
      const result = await sendSponsorRequest(form);
      if (result.ok) {
        setSentFor(result.name);
        window.scrollTo({ top: 0 });
      } else {
        if (result.fieldErrors) setErrors(result.fieldErrors);
        toast.error(result.error);
      }
    } catch {
      toast.error("Something went wrong. Please try again.");
    }
    setSubmitting(false);
  };

  if (sentFor) {
    return (
      <Card>
        <CardContent className="p-6 space-y-5">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="h-6 w-6 text-green-600 flex-shrink-0 mt-0.5" />
            <div>
              <h2 className="text-lg font-semibold">Request sent</h2>
              <p className="text-sm text-muted-foreground mt-1">
                Your request to sponsor {sentFor} is with {organizationName}. Nothing is charged until they approve.
              </p>
            </div>
          </div>
          <ol className="space-y-3 text-sm">
            <li className="flex gap-3">
              <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-green-100 text-xs font-semibold text-green-800">
                1
              </span>
              <span>You submitted the request.</span>
            </li>
            <li className="flex gap-3">
              <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">
                2
              </span>
              <span>{organizationName} checks it against their records and approves it.</span>
            </li>
            <li className="flex gap-3">
              <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold">
                3
              </span>
              <span>You get an email showing the amount and the date of the first payment.</span>
            </li>
          </ol>
          <div className="flex flex-wrap gap-3">
            <Button asChild>
              <Link href="/portal/sponsored">Back to Sponsored</Link>
            </Button>
            <Button
              variant="outline"
              onClick={() => {
                setForm(initial);
                setErrors({});
                setSentFor(null);
              }}
            >
              Sponsor another member
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const fieldError = (field: keyof SponsorRequestForm) =>
    errors[field] ? <p className="text-xs text-destructive">{errors[field]}</p> : null;

  return (
    <form onSubmit={handleSubmit} noValidate>
      <Card>
        <CardContent className="p-6 space-y-6">
          <ul className="rounded-md border bg-muted/40 px-4 py-3 text-sm space-y-1">
            <li>
              <strong>No charge today.</strong> {organizationName} approves the request first.
            </li>
            <li>
              <strong>You stay in charge.</strong> You pay their dues and can sign their agreement for them.
            </li>
            <li>
              <strong>A login is optional.</strong> They only get one if you enter an email address of their own.
            </li>
          </ul>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="sp-first">First name</Label>
              <Input
                id="sp-first"
                value={form.firstName}
                onChange={(e) => set("firstName", e.target.value)}
                autoComplete="off"
                aria-invalid={!!errors.firstName}
              />
              {fieldError("firstName")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sp-middle">
                Middle name <span className="text-muted-foreground font-normal">(optional)</span>
              </Label>
              <Input
                id="sp-middle"
                value={form.middleName}
                onChange={(e) => set("middleName", e.target.value)}
                autoComplete="off"
              />
              {fieldError("middleName")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sp-last">Last name</Label>
              <Input
                id="sp-last"
                value={form.lastName}
                onChange={(e) => set("lastName", e.target.value)}
                autoComplete="off"
                aria-invalid={!!errors.lastName}
              />
              {fieldError("lastName")}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="sp-dob">Date of birth</Label>
              <Input
                id="sp-dob"
                type="date"
                max={today}
                value={form.dateOfBirth}
                onChange={(e) => set("dateOfBirth", e.target.value)}
                aria-invalid={!!errors.dateOfBirth}
              />
              {fieldError("dateOfBirth")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sp-relationship">Who are they to you?</Label>
              <Select value={form.relationship} onValueChange={(v) => set("relationship", v)}>
                <SelectTrigger id="sp-relationship" aria-invalid={!!errors.relationship}>
                  <SelectValue placeholder="Choose one" />
                </SelectTrigger>
                <SelectContent>
                  {PAYER_RELATIONSHIPS.map((r) => (
                    <SelectItem key={r} value={r}>
                      {SPONSOR_RELATIONSHIP_LABELS[r]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {fieldError("relationship")}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="sp-phone">Phone</Label>
              <Input
                id="sp-phone"
                type="tel"
                inputMode="tel"
                placeholder="(555) 555-5555"
                value={form.phone}
                onChange={(e) => set("phone", formatPhoneNumber(e.target.value))}
                aria-invalid={!!errors.phone}
              />
              <p className="text-xs text-muted-foreground">Use your own number if they do not have one.</p>
              {fieldError("phone")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sp-email">
                Their email <span className="text-muted-foreground font-normal">(optional)</span>
              </Label>
              <Input
                id="sp-email"
                type="email"
                value={form.email}
                onChange={(e) => set("email", e.target.value)}
                autoComplete="off"
                aria-invalid={!!errors.email}
              />
              <p className="text-xs text-muted-foreground">
                Leave blank if they do not use email. An address of their own lets them log in and sign for themselves.
              </p>
              {fieldError("email")}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="sp-plan">Plan</Label>
              <Select value={form.planId} onValueChange={choosePlan}>
                <SelectTrigger id="sp-plan" aria-invalid={!!errors.planId}>
                  <SelectValue placeholder="Choose a plan" />
                </SelectTrigger>
                <SelectContent>
                  {plans.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {fieldError("planId")}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sp-frequency">How often to pay</Label>
              <Select
                value={frequency ?? ""}
                // Radix fires "" when the option list changes under it; that must
                // not wipe the schedule choosePlan just set.
                onValueChange={(v) => {
                  if (v) set("billingFrequency", v);
                }}
                disabled={!plan}
              >
                <SelectTrigger id="sp-frequency" aria-invalid={!!errors.billingFrequency}>
                  <SelectValue placeholder={plan ? "Choose one" : "Choose a plan first"} />
                </SelectTrigger>
                <SelectContent>
                  {frequencies.map((f) => (
                    <SelectItem key={f} value={f}>
                      {FREQUENCY_LABEL[f]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {fieldError("billingFrequency")}
            </div>
          </div>

          {plan && frequency && duesCents !== null && (
            <div className="rounded-md border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900 space-y-1">
              <p>
                Dues: <strong>{usd(duesCents)}</strong> {FREQUENCY_PHRASE[frequency]}
                {relationship ? "" : " (may be lower once you choose who they are to you)"}.
              </p>
              {plan.enrollmentFeeCents > 0 && (
                <p>
                  New members also pay a one-time enrollment fee of {usd(plan.enrollmentFeeCents)}. {organizationName}{" "}
                  waives it for returning members.
                </p>
              )}
              <p>
                {cardLabel
                  ? `Once approved, dues are charged to your card on file (${cardLabel}). If an enrollment fee or past dues are owed, you get an email with the total to confirm first.`
                  : "Once approved, you get an email with a link to add a card. Nothing is charged before that."}
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="sp-note">
              Note for the masjid <span className="text-muted-foreground font-normal">(optional)</span>
            </Label>
            <Textarea
              id="sp-note"
              rows={3}
              maxLength={MAX_NOTE_LENGTH}
              value={form.note}
              onChange={(e) => set("note", e.target.value)}
              placeholder="For example: she was a member before, or her dues are paid through December."
            />
            <p className="text-xs text-muted-foreground">
              {organizationName} checks this against their records before billing begins.
            </p>
            {fieldError("note")}
          </div>

          <div className="flex flex-wrap justify-end gap-3">
            <Button variant="outline" asChild>
              <Link href="/portal/sponsored">Cancel</Link>
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Sending...
                </>
              ) : (
                "Submit for review"
              )}
            </Button>
          </div>
        </CardContent>
      </Card>
    </form>
  );
}
