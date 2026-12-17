/**
 * Heads-up before an automatic charge
 *
 * Daily job. A few days before a yearly or twice-a-year subscription charges,
 * email whoever's card it is (the payer for a sponsored member) with the
 * amount and the date. Families asked for this: a $250-$500 charge with no
 * warning is what generates the phone calls. Monthly members are left alone;
 * a notice every month is noise.
 *
 * The amount and date come from the Stripe subscription itself, checked
 * against the ledger. If the two disagree about the date, no email goes out
 * and the membership is reported for a human to look at: a notice with the
 * wrong date is worse than none.
 *
 * Sent-state is derived from email_logs (an upcoming_charge row for the member
 * in the last two weeks), the same way overdue reminders are.
 */

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { getTodayInOrgTimezone } from "./invoice-generator";
import { sendUpcomingChargeEmail } from "@/lib/email/send-upcoming-charge";
import { formatPaymentMethodLabel } from "@/lib/utils/payment-method";
import type { BillingFrequency, PaymentMethodDetails } from "@/lib/types";

/** First notice goes out this many days before the charge. */
export const NOTICE_DAYS_BEFORE = 7;
/** Closer than this and the notice is skipped: too late to act on. */
export const NOTICE_MIN_DAYS_BEFORE = 2;
/** Ledger and Stripe may differ by this much (timezones, the 28th rule) and still be "the same day". */
const MAX_DATE_DRIFT_DAYS = 3;
/** One notice per charge: nothing else sent to this member this recently. */
const DEDUPE_DAYS = 14;

const NOTICE_FREQUENCIES: BillingFrequency[] = ["annual", "biannual"];

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Due dates that get a notice on `today`, inclusive. A missed cron day is caught up the next day. */
export function noticeWindow(today: string): { from: string; to: string } {
  return { from: addDays(today, NOTICE_MIN_DAYS_BEFORE), to: addDays(today, NOTICE_DAYS_BEFORE) };
}

export type StripeChargeCheck =
  | { ok: true; amountCents: number }
  | { ok: false; reason: "paused" | "not_collecting" | "no_amount" | "date_mismatch"; detail?: string };

/**
 * Does Stripe agree that this subscription will charge on (about) the ledger's
 * due date, and for how much?
 */
export function checkStripeCharge(input: {
  ledgerDue: string;
  status: string;
  paused: boolean;
  /** Unix seconds of the subscription's next invoice (trial end, or current period end). */
  nextChargeAt: number | null;
  amountCents: number;
}): StripeChargeCheck {
  if (input.paused) return { ok: false, reason: "paused" };
  if (input.status !== "active" && input.status !== "trialing") {
    return { ok: false, reason: "not_collecting", detail: input.status };
  }
  if (!input.amountCents || input.amountCents <= 0) return { ok: false, reason: "no_amount" };
  if (!input.nextChargeAt) return { ok: false, reason: "date_mismatch", detail: "Stripe has no next charge date" };

  const stripeDate = new Date(input.nextChargeAt * 1000).toISOString().slice(0, 10);
  const driftDays = Math.abs(Date.parse(`${stripeDate}T00:00:00Z`) - Date.parse(`${input.ledgerDue}T00:00:00Z`)) / 86_400_000;
  if (driftDays > MAX_DATE_DRIFT_DAYS) {
    return { ok: false, reason: "date_mismatch", detail: `ledger ${input.ledgerDue}, Stripe ${stripeDate}` };
  }
  return { ok: true, amountCents: input.amountCents };
}

function readSubscription(sub: Stripe.Subscription) {
  const item = sub.items.data[0];
  const periodEnd =
    (item as unknown as { current_period_end?: number } | undefined)?.current_period_end ??
    (sub as unknown as { current_period_end?: number }).current_period_end ??
    null;
  return {
    status: sub.status,
    paused: !!sub.pause_collection,
    nextChargeAt: sub.status === "trialing" && sub.trial_end ? sub.trial_end : periodEnd,
    amountCents: sub.items.data.reduce((sum, i) => sum + (i.price.unit_amount || 0) * (i.quantity || 1), 0),
  };
}

export interface UpcomingNotice {
  membershipId: string;
  memberName: string;
  recipient: string;
  payingFor: boolean;
  chargeDate: string;
  amount: string;
}

export interface UpcomingChargeRunResult {
  today: string;
  sent: UpcomingNotice[];
  skipped: Array<{ membershipId: string; memberName: string; reason: string }>;
  errors: Array<{ membershipId: string; error: string }>;
}

interface MemberRow {
  id: string;
  first_name: string | null;
  middle_name: string | null;
  last_name: string | null;
  email: string | null;
  preferred_language: string | null;
}

const fullName = (m: MemberRow | null | undefined) =>
  [m?.first_name, m?.middle_name, m?.last_name].filter(Boolean).join(" ");

export async function processUpcomingChargeNotices(
  organizationId: string,
  supabase: SupabaseClient,
  options: { dryRun?: boolean; today?: string } = {}
): Promise<UpcomingChargeRunResult> {
  const { data: org } = await supabase.from("organizations").select("timezone").eq("id", organizationId).single();
  const today = options.today || getTodayInOrgTimezone(org?.timezone || "America/Los_Angeles");
  const result: UpcomingChargeRunResult = { today, sent: [], skipped: [], errors: [] };

  if (!stripe) return result;

  const window = noticeWindow(today);
  const { data, error } = await supabase
    .from("memberships")
    .select(
      `
      id,
      member_id,
      billing_frequency,
      next_payment_due,
      stripe_subscription_id,
      payment_method,
      payer_member_id,
      member:members!memberships_member_id_fkey(id, first_name, middle_name, last_name, email, preferred_language),
      plan:plans(name)
    `
    )
    .eq("organization_id", organizationId)
    .in("status", ["current", "pending", "lapsed"])
    .in("subscription_status", ["active", "trialing"])
    .in("billing_frequency", NOTICE_FREQUENCIES)
    .not("stripe_subscription_id", "is", null)
    .gte("next_payment_due", window.from)
    .lte("next_payment_due", window.to)
    .order("next_payment_due", { ascending: true });
  if (error) {
    throw new Error(`Failed to query upcoming charges: ${error.message}`);
  }

  for (const row of data || []) {
    const member = (Array.isArray(row.member) ? row.member[0] : row.member) as MemberRow | null;
    const plan = (Array.isArray(row.plan) ? row.plan[0] : row.plan) as { name: string } | null;
    const memberName = fullName(member);

    try {
      // Whoever holds the card gets the notice.
      let payer: MemberRow | null = null;
      if (row.payer_member_id) {
        const { data: payerRow } = await supabase
          .from("members")
          .select("id, first_name, middle_name, last_name, email, preferred_language")
          .eq("id", row.payer_member_id)
          .single();
        payer = payerRow as MemberRow | null;
      }
      const recipient = payer?.email ? payer : member;
      if (!recipient?.email) {
        result.skipped.push({ membershipId: row.id, memberName, reason: "no_email" });
        continue;
      }
      const payingFor = !!payer?.email && payer.id !== member?.id;

      const since = new Date(Date.now() - DEDUPE_DAYS * 86_400_000).toISOString();
      const { data: already, error: logError } = await supabase
        .from("email_logs")
        .select("id")
        .eq("organization_id", organizationId)
        .eq("member_id", row.member_id)
        .eq("template_type", "upcoming_charge")
        .neq("status", "failed")
        .gte("created_at", since)
        .limit(1);
      if (logError) throw new Error(logError.message);
      if (already && already.length > 0) continue;

      const sub = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
      const check = checkStripeCharge({ ledgerDue: row.next_payment_due, ...readSubscription(sub) });
      if (!check.ok) {
        result.skipped.push({
          membershipId: row.id,
          memberName,
          reason: check.detail ? `${check.reason}: ${check.detail}` : check.reason,
        });
        continue;
      }

      const amount = (check.amountCents / 100).toFixed(2);
      const notice: UpcomingNotice = {
        membershipId: row.id,
        memberName,
        recipient: recipient.email,
        payingFor,
        chargeDate: row.next_payment_due,
        amount,
      };

      if (!options.dryRun) {
        const send = await sendUpcomingChargeEmail({
          to: recipient.email,
          recipientName: fullName(recipient),
          memberId: row.member_id,
          memberName,
          payingForName: payingFor ? memberName : undefined,
          organizationId,
          amount,
          chargeDate: row.next_payment_due,
          planName: plan?.name || "Membership",
          billingFrequency: row.billing_frequency as BillingFrequency,
          paymentMethodLabel: row.payment_method
            ? formatPaymentMethodLabel(row.payment_method as PaymentMethodDetails, { mask: "****" })
            : "Card on file",
          language: recipient.preferred_language === "fa" ? "fa" : "en",
        });
        if (!send.success) throw new Error(send.error || "Email send failed");
      }
      result.sent.push(notice);
    } catch (err) {
      result.errors.push({ membershipId: row.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return result;
}
