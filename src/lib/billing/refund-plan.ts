/**
 * What a refund does, decided in one place before any money moves.
 *
 * Pure and client-safe: the admin's dialog shows these numbers and the server
 * runs the same function again on what it reads from the database and Stripe.
 *
 * Rules:
 *   - Never more than what is left: total charged minus what was already
 *     given back (by the app or directly in Stripe).
 *   - A refund that brings the total given back to the full charge marks the
 *     payment "refunded". Anything less leaves it "completed" with the amount
 *     recorded.
 *   - Months are only taken back when the admin says so, never more than the
 *     payment credited. Taking months back moves the next due date earlier by
 *     the same number of months.
 */

export interface RefundPlanInput {
  /** What the member was charged, in dollars. */
  totalCharged: number;
  /** Already given back, in cents: the larger of the ledger's and Stripe's figure. */
  alreadyRefundedCents: number;
  /** Dollars to give back now. Omitted = everything that is left. */
  amount?: number | null;
  /** Months this payment added to the membership. */
  monthsCredited: number;
  /** Months to take back. Omitted = all of them on a full refund, none on a partial one. */
  takeBackMonths?: number | null;
  membership: { paidMonths: number; nextPaymentDue: string | null };
}

export type RefundPlan =
  | {
      ok: true;
      refundCents: number;
      /** Total given back after this refund. */
      totalRefundedCents: number;
      isFull: boolean;
      takeBackMonths: number;
      newPaidMonths: number;
      /** Unchanged when no months are taken back or there is no due date. */
      newNextPaymentDue: string | null;
    }
  | { ok: false; error: string };

/** "YYYY-MM-DD" moved back by whole months, clamped to the last day of a shorter month. */
export function monthsEarlier(ymd: string, months: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  if (!m || months <= 0) return ymd.slice(0, 10);
  const year = Number(m[1]);
  const monthIndex = Number(m[2]) - 1;
  const day = Number(m[3]);
  const total = year * 12 + monthIndex - months;
  const newYear = Math.floor(total / 12);
  const newMonth = total - newYear * 12;
  const lastDay = new Date(Date.UTC(newYear, newMonth + 1, 0)).getUTCDate();
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(newYear, 4)}-${pad(newMonth + 1)}-${pad(Math.min(day, lastDay))}`;
}

export function planRefund(input: RefundPlanInput): RefundPlan {
  const chargedCents = Math.round((Number(input.totalCharged) || 0) * 100);
  const already = Math.max(0, Math.round(input.alreadyRefundedCents || 0));
  const leftCents = chargedCents - already;

  if (chargedCents <= 0) return { ok: false, error: "This payment has no amount to refund." };
  if (leftCents <= 0) return { ok: false, error: "This payment has already been refunded in full." };

  let refundCents = leftCents;
  if (input.amount !== undefined && input.amount !== null) {
    if (typeof input.amount !== "number" || !Number.isFinite(input.amount)) {
      return { ok: false, error: "Enter a valid refund amount." };
    }
    refundCents = Math.round(input.amount * 100);
  }
  if (refundCents <= 0) return { ok: false, error: "Enter a refund amount greater than zero." };
  if (refundCents > leftCents) {
    return {
      ok: false,
      error: `The most that can be refunded is $${(leftCents / 100).toFixed(2)}.`,
    };
  }

  const totalRefundedCents = already + refundCents;
  const isFull = totalRefundedCents >= chargedCents;

  const credited = Math.max(0, Math.floor(input.monthsCredited || 0));
  let takeBackMonths = isFull ? credited : 0;
  if (input.takeBackMonths !== undefined && input.takeBackMonths !== null) {
    if (!Number.isInteger(input.takeBackMonths) || input.takeBackMonths < 0) {
      return { ok: false, error: "Months to take back must be a whole number." };
    }
    if (input.takeBackMonths > credited) {
      return {
        ok: false,
        error: `This payment only added ${credited} month${credited === 1 ? "" : "s"}.`,
      };
    }
    takeBackMonths = input.takeBackMonths;
  }

  const paidMonths = Math.max(0, Math.floor(input.membership.paidMonths || 0));
  const due = input.membership.nextPaymentDue ? input.membership.nextPaymentDue.slice(0, 10) : null;

  return {
    ok: true,
    refundCents,
    totalRefundedCents,
    isFull,
    takeBackMonths,
    newPaidMonths: Math.max(0, paidMonths - takeBackMonths),
    newNextPaymentDue: due && takeBackMonths > 0 ? monthsEarlier(due, takeBackMonths) : due,
  };
}
