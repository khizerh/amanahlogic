/**
 * Refund a payment from the admin.
 *
 * Why this exists: every member payment lands on the platform's Stripe account
 * and is forwarded to the organization. A refund made by hand in the Stripe
 * dashboard comes out of the PLATFORM's balance unless "reverse the transfer"
 * is ticked, and it never reaches the ledger. Three refunds were lost that
 * way. Here the transfer is always reversed, the platform's fee is always
 * given back with it, and the payment row is always updated.
 *
 * Order: Stripe first, then the ledger. If the ledger write fails after
 * Stripe has refunded, pressing Refund again is safe: the Stripe call carries
 * an idempotency key built from the payment and how much the ledger says was
 * already given back, which has not changed, so Stripe returns the same
 * refund instead of making a second one.
 *
 * Cash, check and Zelle payments have nothing in Stripe: the admin hands the
 * money back themselves and this only records it.
 *
 * Not done here: stopping auto-pay. A refund does not cancel a subscription.
 */

import "server-only";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";

import { stripe } from "@/lib/stripe";
import { createClientForContext } from "@/lib/supabase/server";
import { planRefund, type RefundPlan } from "@/lib/billing/refund-plan";

export class RefundError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "RefundError";
  }
}

export interface RefundPaymentInput {
  organizationId: string;
  paymentId: string;
  /** Dollars. Omitted = everything that is left. */
  amount?: number | null;
  /** Omitted = all credited months on a full refund, none on a partial one. */
  takeBackMonths?: number | null;
  /** Shown in the payment's notes. */
  reason?: string | null;
  /** Who pressed the button (email), for the note. */
  refundedBy?: string | null;
  client?: SupabaseClient;
}

export interface RefundPaymentResult {
  paymentId: string;
  refundedCents: number;
  totalRefundedCents: number;
  isFull: boolean;
  /** Null for cash / check / Zelle. */
  stripeRefundId: string | null;
  /** Stripe pulled the money back from the organization. False only when the charge was never forwarded. */
  transferReversed: boolean;
  takeBackMonths: number;
  /** The refund went out but part of the record could not be saved. */
  warning?: string;
}

type PlanOk = Extract<RefundPlan, { ok: true }>;

interface PaymentRow {
  id: string;
  organization_id: string;
  membership_id: string;
  type: string;
  method: string | null;
  status: string;
  total_charged: number | string;
  months_credited: number | null;
  refunded_amount: number | string | null;
  stripe_payment_intent_id: string | null;
  stripe_charge_id: string | null;
  stripe_refund_ids: string[] | null;
  notes: string | null;
}

const toCents = (dollars: number | string | null | undefined) => Math.round((Number(dollars) || 0) * 100);

/** The Stripe charge behind a payment row, or null when the row carries no Stripe id. */
async function findCharge(row: PaymentRow): Promise<Stripe.Charge | null> {
  if (!stripe) throw new RefundError("Stripe is not configured", 503);
  if (row.stripe_charge_id) {
    return stripe.charges.retrieve(row.stripe_charge_id);
  }
  if (row.stripe_payment_intent_id) {
    const intent = await stripe.paymentIntents.retrieve(row.stripe_payment_intent_id, {
      expand: ["latest_charge"],
    });
    const charge = intent.latest_charge;
    return charge && typeof charge !== "string" ? charge : null;
  }
  return null;
}

export async function refundPayment(input: RefundPaymentInput): Promise<RefundPaymentResult> {
  const { organizationId, paymentId } = input;
  const client = input.client ?? (await createClientForContext());

  const { data: row, error: readError } = await client
    .from("payments")
    .select(
      "id, organization_id, membership_id, type, method, status, total_charged, months_credited, refunded_amount, stripe_payment_intent_id, stripe_charge_id, stripe_refund_ids, notes"
    )
    .eq("id", paymentId)
    .eq("organization_id", organizationId)
    .maybeSingle<PaymentRow>();
  if (readError) throw readError;
  if (!row) throw new RefundError("Payment not found", 404);
  if (row.status === "refunded") throw new RefundError("This payment has already been refunded in full.", 409);
  if (row.status !== "completed") throw new RefundError("Only a completed payment can be refunded.", 400);

  const { data: membership, error: membershipError } = await client
    .from("memberships")
    .select("id, paid_months, next_payment_due, enrollment_fee_status")
    .eq("id", row.membership_id)
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (membershipError) throw membershipError;
  if (!membership) throw new RefundError("Membership not found", 404);

  const ledgerRefundedCents = toCents(row.refunded_amount);
  const isStripe = row.method === "stripe";

  let charge: Stripe.Charge | null = null;
  if (isStripe) {
    charge = await findCharge(row);
    if (!charge) {
      throw new RefundError(
        "This payment is not linked to a Stripe charge (older payments were imported without one), so it cannot be refunded from here.",
        400
      );
    }
    if (charge.status !== "succeeded") {
      throw new RefundError("Stripe has not finished collecting this payment yet, so it cannot be refunded.", 400);
    }
  }

  // Stripe knows about a refund the ledger does not: one made by hand in the
  // dashboard, or one of ours whose record failed to save. Record it and stop.
  // Nothing new is refunded on this press, so a retry can never pay twice; the
  // admin sees the corrected numbers and can refund more if that is still wanted.
  if (charge && charge.amount_refunded > ledgerRefundedCents) {
    return syncRefundsFromStripe({ input, client, row, charge, ledgerRefundedCents });
  }

  const alreadyRefundedCents = ledgerRefundedCents;
  const plan = planRefund({
    totalCharged: charge ? charge.amount / 100 : Number(row.total_charged) || 0,
    alreadyRefundedCents,
    amount: input.amount,
    monthsCredited: row.months_credited || 0,
    takeBackMonths: input.takeBackMonths,
    membership: {
      paidMonths: (membership.paid_months as number) || 0,
      nextPaymentDue: (membership.next_payment_due as string) || null,
    },
  });
  if (!plan.ok) throw new RefundError(plan.error, 400);

  // ---- Stripe
  let stripeRefund: Stripe.Refund | null = null;
  const transferReversed = !!charge?.transfer;
  if (charge) {
    if (!stripe) throw new RefundError("Stripe is not configured", 503);
    try {
      stripeRefund = await stripe.refunds.create(
        {
          charge: charge.id,
          amount: plan.refundCents,
          // Pull the money back from the organization and return the platform's
          // fee with it. Both only exist on a charge that was forwarded.
          ...(charge.transfer ? { reverse_transfer: true } : {}),
          ...(charge.application_fee ? { refund_application_fee: true } : {}),
          metadata: {
            payment_id: row.id,
            organization_id: organizationId,
            source: "admin_refund",
          },
        },
        { idempotencyKey: `refund:${row.id}:${ledgerRefundedCents}:${plan.refundCents}` }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Stripe refused the refund";
      throw new RefundError(`Stripe did not make the refund: ${message}`, 400);
    }
    if (stripeRefund.status === "failed" || stripeRefund.status === "canceled") {
      throw new RefundError("Stripe could not complete the refund. Nothing was changed.", 400);
    }
  }

  return recordRefund({ input, client, row, membership, plan, ledgerRefundedCents, stripeRefund, transferReversed });
}

/** Bring the payment row up to what Stripe already shows as refunded. Moves no money. */
async function syncRefundsFromStripe(args: {
  input: RefundPaymentInput;
  client: SupabaseClient;
  row: PaymentRow;
  charge: Stripe.Charge;
  ledgerRefundedCents: number;
}): Promise<RefundPaymentResult> {
  const { input, client, row, charge, ledgerRefundedCents } = args;
  if (!stripe) throw new RefundError("Stripe is not configured", 503);
  const now = new Date().toISOString();

  const listed = await stripe.refunds.list({ charge: charge.id, limit: 100 });
  const known = new Set(row.stripe_refund_ids || []);
  const missing = listed.data.filter((r) => !known.has(r.id) && r.status !== "failed" && r.status !== "canceled");
  const isFull = charge.amount_refunded >= charge.amount;
  const foundCents = charge.amount_refunded - ledgerRefundedCents;

  const note = `Stripe already showed $${(foundCents / 100).toFixed(2)} refunded on this payment; recorded here on ${now.slice(0, 10)} [${missing.map((r) => r.id).join(", ") || "no refund id"}]`;
  const { data: updated, error } = await client
    .from("payments")
    .update({
      refunded_amount: charge.amount_refunded / 100,
      refunded_at: now,
      status: isFull ? "refunded" : "completed",
      stripe_refund_ids: [...known, ...missing.map((r) => r.id)],
      notes: [row.notes, note].filter(Boolean).join("\n"),
      updated_at: now,
    })
    .eq("id", row.id)
    .eq("organization_id", input.organizationId)
    .eq("refunded_amount", ledgerRefundedCents / 100)
    .select("id");
  if (error || !updated || updated.length === 0) {
    console.error("[Refund] could not record refunds found in Stripe", { paymentId: row.id, error });
    throw new RefundError(
      "Stripe already shows a refund on this payment, and the record could not be updated to match. Nothing new was refunded. Please try again.",
      500
    );
  }

  return {
    paymentId: row.id,
    refundedCents: 0,
    totalRefundedCents: charge.amount_refunded,
    isFull,
    stripeRefundId: null,
    transferReversed: false,
    takeBackMonths: 0,
    warning: `Stripe already showed $${(foundCents / 100).toFixed(2)} refunded on this payment that was not recorded here. The record now matches and nothing new was refunded.${isFull ? "" : " Press Refund again if more should go back."} The member's paid months were not changed.`,
  };
}

async function recordRefund(args: {
  input: RefundPaymentInput;
  client: SupabaseClient;
  row: PaymentRow;
  membership: Record<string, unknown>;
  plan: PlanOk;
  ledgerRefundedCents: number;
  stripeRefund: Stripe.Refund | null;
  transferReversed: boolean;
}): Promise<RefundPaymentResult> {
  const { input, client, row, membership, plan, ledgerRefundedCents, stripeRefund, transferReversed } = args;
  const now = new Date().toISOString();

  const result: RefundPaymentResult = {
    paymentId: row.id,
    refundedCents: plan.refundCents,
    totalRefundedCents: plan.totalRefundedCents,
    isFull: plan.isFull,
    stripeRefundId: stripeRefund?.id ?? null,
    transferReversed,
    takeBackMonths: plan.takeBackMonths,
  };

  // The same refund pressed twice lands here twice with the same Stripe id.
  if (stripeRefund && (row.stripe_refund_ids || []).includes(stripeRefund.id)) {
    return result;
  }

  const noteParts = [
    `Refunded $${(plan.refundCents / 100).toFixed(2)} on ${now.slice(0, 10)}`,
    input.refundedBy ? `by ${input.refundedBy}` : null,
    input.reason ? `(${input.reason.trim().slice(0, 300)})` : null,
    stripeRefund ? `[${stripeRefund.id}]` : "[recorded only: cash, check or Zelle]",
  ].filter(Boolean);
  const notes = [row.notes, noteParts.join(" ")].filter(Boolean).join("\n");

  // Compare-and-set on the amount already refunded, so two requests cannot both add theirs.
  const { data: updated, error: updateError } = await client
    .from("payments")
    .update({
      refunded_amount: plan.totalRefundedCents / 100,
      refunded_at: now,
      status: plan.isFull ? "refunded" : "completed",
      stripe_refund_ids: [...(row.stripe_refund_ids || []), ...(stripeRefund ? [stripeRefund.id] : [])],
      notes,
      updated_at: now,
    })
    .eq("id", row.id)
    .eq("organization_id", input.organizationId)
    .eq("refunded_amount", ledgerRefundedCents / 100)
    .select("id");

  if (updateError || !updated || updated.length === 0) {
    console.error("[Refund] ledger not updated after the refund", {
      paymentId: row.id,
      stripeRefundId: stripeRefund?.id,
      error: updateError,
    });
    if (!stripeRefund) {
      throw new RefundError("The refund could not be recorded. Please try again.", 500);
    }
    result.warning =
      "The refund went out in Stripe, but the payment record could not be updated. Press Refund again to record it; it will not refund twice.";
    return result;
  }

  // ---- Membership: months taken back, and a fully refunded enrollment fee is unpaid again.
  const membershipUpdate: Record<string, unknown> = {};
  if (plan.takeBackMonths > 0) {
    membershipUpdate.paid_months = plan.newPaidMonths;
    if (plan.newNextPaymentDue) membershipUpdate.next_payment_due = plan.newNextPaymentDue;
  }
  if (plan.isFull && row.type === "enrollment_fee" && membership.enrollment_fee_status === "paid") {
    membershipUpdate.enrollment_fee_status = "unpaid";
  }
  if (Object.keys(membershipUpdate).length > 0) {
    const { error: memberError } = await client
      .from("memberships")
      .update({ ...membershipUpdate, updated_at: now })
      .eq("id", row.membership_id)
      .eq("organization_id", input.organizationId);
    if (memberError) {
      console.error("[Refund] membership not updated after the refund", { paymentId: row.id, error: memberError });
      result.warning =
        "The refund is done and recorded, but the member's paid months could not be changed. Fix them on the member's page.";
    }
  }

  return result;
}
