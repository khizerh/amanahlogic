/**
 * "Paid through" is how the masjid talks about a member's dues ("paid through
 * Dec 31"). The ledger stores the day after: next_payment_due.
 *
 * No imports on purpose, like next-due-date.ts: the route and the dialog both
 * call this so they agree on what a date means before anything is saved.
 *
 * Dates are plain "YYYY-MM-DD" strings in the organization's calendar.
 */

/** Stripe needs notice to move a charge; the rest of the code uses 48 hours. */
export const MIN_DAYS_AHEAD_FOR_SUBSCRIPTION = 3;
const MAX_YEARS_FROM_TODAY = 3;

export type PaidThroughPlan =
  | {
      ok: true;
      /** The day after paid-through: when the next dues are owed (and charged, on auto-pay). */
      nextPaymentDue: string;
      /** Day of the month the membership bills on from here on. */
      billingDay: number;
    }
  | { ok: false; error: string };

function parseYmdStrict(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  // Reject dates the calendar rolled over (2027-02-30 becomes March 2).
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date;
}

function toYmd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

export function planPaidThrough(input: {
  paidThrough: string;
  /** Today in the organization's timezone. */
  today: string;
  /** True when a Stripe subscription will be moved to the new date. */
  hasLiveSubscription: boolean;
}): PaidThroughPlan {
  const paidThrough = parseYmdStrict(input.paidThrough);
  const today = parseYmdStrict(input.today);
  if (!paidThrough || !today) {
    return { ok: false, error: "Enter a valid date." };
  }

  const nextDue = addDays(paidThrough, 1);
  const billingDay = nextDue.getUTCDate();

  // The ledger's billing day stops at the 28th so every month has it. A later
  // day would have Stripe charging on the 29th-31st while the ledger says 28th.
  if (billingDay > 28) {
    return {
      ok: false,
      error: "Pick a date where the next day is the 1st to the 28th (for example the last day of a month).",
    };
  }

  const yearsOut = (years: number) =>
    new Date(Date.UTC(today.getUTCFullYear() + years, today.getUTCMonth(), today.getUTCDate()));
  if (nextDue > yearsOut(MAX_YEARS_FROM_TODAY) || nextDue < yearsOut(-MAX_YEARS_FROM_TODAY)) {
    return { ok: false, error: `Pick a date within ${MAX_YEARS_FROM_TODAY} years of today.` };
  }

  if (input.hasLiveSubscription && nextDue < addDays(today, MIN_DAYS_AHEAD_FOR_SUBSCRIPTION)) {
    return {
      ok: false,
      error: `This member is on auto-pay, so the next charge has to be at least ${MIN_DAYS_AHEAD_FOR_SUBSCRIPTION} days away. To collect sooner, use Collect Past Dues.`,
    };
  }

  return { ok: true, nextPaymentDue: toYmd(nextDue), billingDay };
}
