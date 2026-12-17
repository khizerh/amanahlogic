/**
 * Due-date arithmetic for the ledger.
 *
 * No imports on purpose: anything that has to land on the same date as the
 * ledger (a subscription's first charge, for one) calls the same function
 * settlePayment does, instead of re-deriving the date and drifting from it.
 *
 * Dates are plain "YYYY-MM-DD" strings in the organization's calendar.
 */

/**
 * Add N months to a date while preserving "anniversary day" semantics.
 * If the current date is the last day of its month, the result is the last day
 * of the target month. Otherwise, clamp to the last day if the day doesn't exist.
 */
export function addMonthsPreserveDay(date: Date, monthsToAdd: number, preferredDay?: number): Date {
  const dayToUse = preferredDay || date.getDate();

  const totalMonths = date.getMonth() + monthsToAdd;
  const targetYear = date.getFullYear() + Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;

  const lastDayTargetMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  const targetDay = Math.min(dayToUse, lastDayTargetMonth);

  return new Date(targetYear, targetMonth, targetDay);
}

function parseYmd(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function toYmd(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new RangeError("Invalid date in due-date calculation");
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export interface NextDueDateInput {
  /** The membership's current next_payment_due, or null before a first payment. */
  nextPaymentDue: string | null;
  /** The membership's billing_anniversary_day, if it has one. */
  billingAnniversaryDay: number | null | undefined;
  monthsCredited: number;
  /** Today in the organization's timezone. Only used before a first payment. */
  today: string;
}

export interface NextDueDateResult {
  /** What next_payment_due becomes once the months are credited. */
  nextPaymentDue: string | null;
  /** Set when this payment fixes the billing day for the first time. */
  newBillingAnniversaryDay: number | null;
}

/**
 * The membership's next due date after `monthsCredited` more months are paid.
 *
 * An existing due date moves forward by that many months, landing on the
 * billing day. With no due date yet (first payment) the cycle starts this
 * month on the billing day, or on today's day (capped at 28) if none is set.
 */
export function nextDueDateAfterPayment(input: NextDueDateInput): NextDueDateResult {
  const { nextPaymentDue, billingAnniversaryDay, monthsCredited, today } = input;

  if (monthsCredited <= 0) {
    return { nextPaymentDue, newBillingAnniversaryDay: null };
  }

  let currentDueDate: Date;
  let newBillingAnniversaryDay: number | null = null;

  if (nextPaymentDue) {
    currentDueDate = parseYmd(nextPaymentDue);
  } else {
    // First payment: determine billing anchor day.
    // If billing_anniversary_day is already set (e.g. from subscription creation),
    // use that so the cycle is predictable regardless of when payment clears (ACH delay).
    // Otherwise fall back to today's date.
    const todayDate = parseYmd(today);
    const billingDay = billingAnniversaryDay || Math.min(todayDate.getDate(), 28);

    currentDueDate = new Date(todayDate.getFullYear(), todayDate.getMonth(), billingDay);
    // Persist the billing anniversary day so future cycles use this anchor
    if (!billingAnniversaryDay) {
      newBillingAnniversaryDay = billingDay;
    }
  }

  const anchorDay = newBillingAnniversaryDay || billingAnniversaryDay || currentDueDate.getDate();
  const advanced = addMonthsPreserveDay(currentDueDate, monthsCredited, anchorDay);

  return { nextPaymentDue: toYmd(advanced), newBillingAnniversaryDay };
}

export interface ReaderBillingStart {
  /** The day the new subscription takes its first automatic charge. */
  firstChargeDate: string;
  /**
   * first_payment: no due date yet, the cycle starts today.
   * ledger: the charge lands on the ledger's next due date.
   * full_period: the ledger's date is less than a period away (the member was
   *   overdue), so the charge lands a full period from today instead.
   */
  basis: "first_payment" | "ledger" | "full_period";
  /** Billing day to save before the payment is credited, so the ledger starts its cycle today. */
  billingDayBeforeSettle: number | null;
  /** Billing day to save after the payment is credited, so later cycles follow the charge day. */
  billingDayAfterSettle: number | null;
}

/**
 * When a subscription created from an in-person (card reader) payment should
 * take its first automatic charge: the later of
 *   - the ledger's next due date once this payment is credited, and
 *   - a full period from today.
 *
 * The first half is the fix. The reader used to schedule the charge a period
 * from today regardless, so a member who was already paid ahead was set up to
 * be charged while the ledger still showed them covered (one family: a full
 * year early).
 *
 * The second half protects a member who was overdue. Their ledger date after
 * this payment is less than a period away, possibly still in the past. Nobody
 * at the reader agreed to collect past dues, so they are not charged sooner
 * than a full period from today; what they still owe stays visible on the
 * ledger for the admin to collect or waive.
 */
export function planReaderSubscriptionStart(input: NextDueDateInput): ReaderBillingStart {
  const { nextPaymentDue, billingAnniversaryDay, monthsCredited, today } = input;

  // Stripe bills on the day of the first charge from then on. The ledger's
  // billing day cannot be later than the 28th, so a cycle started today starts
  // no later than the 28th either.
  const todayDate = parseYmd(today);
  const tapDay = Math.min(todayDate.getDate(), 28);

  if (!nextPaymentDue) {
    // The billing day on the row is the day the record was created, which means
    // nothing once they pay. Start the cycle on the day the card was tapped.
    const ledger = nextDueDateAfterPayment({
      nextPaymentDue: null,
      billingAnniversaryDay: tapDay,
      monthsCredited,
      today,
    });
    return {
      firstChargeDate: ledger.nextPaymentDue as string,
      basis: "first_payment",
      billingDayBeforeSettle: tapDay,
      billingDayAfterSettle: null,
    };
  }

  const ledgerDue = nextDueDateAfterPayment({ nextPaymentDue, billingAnniversaryDay, monthsCredited, today })
    .nextPaymentDue as string;
  const fromToday = new Date(todayDate.getFullYear(), todayDate.getMonth(), tapDay);
  const fullPeriodFromToday = toYmd(addMonthsPreserveDay(fromToday, monthsCredited, tapDay));

  if (ledgerDue >= fullPeriodFromToday) {
    return {
      firstChargeDate: ledgerDue,
      basis: "ledger",
      billingDayBeforeSettle: null,
      billingDayAfterSettle: null,
    };
  }

  return {
    firstChargeDate: fullPeriodFromToday,
    basis: "full_period",
    billingDayBeforeSettle: null,
    billingDayAfterSettle: tapDay,
  };
}

/** "YYYY-MM-DD" as the Unix time Stripe is given for that day (00:00 UTC, as the card-setup flow does). */
export function dueDateToStripeTimestamp(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  const ms = Date.UTC(year, month - 1, day);
  if (Number.isNaN(ms)) {
    throw new RangeError(`Invalid due date: ${date}`);
  }
  return Math.floor(ms / 1000);
}

/**
 * Which due date a card-setup link should honor when the card is finally saved.
 *
 * A link carries a copy of the member's schedule from the day it was sent. If
 * the admin has since marked the member paid through a later date, the ledger
 * wins: charging on the link's old schedule would bill someone who is covered.
 *
 * The ledger only ever defers the charge here. When it shows no future date
 * the link's own copy is used unchanged, so a link that sat past its due date
 * behaves exactly as it did before (past dues stay the admin's decision).
 */
export function resolveSetupSchedule(input: {
  ledgerNextPaymentDue: string | null | undefined;
  linkSaysCurrent: boolean;
  linkNextPaymentDue: string | null | undefined;
  /** Today in the organization's timezone. */
  today: string;
}): { memberIsCurrent: boolean; nextPaymentDue: string | undefined } {
  const { ledgerNextPaymentDue, linkSaysCurrent, linkNextPaymentDue, today } = input;

  if (
    ledgerNextPaymentDue &&
    /^\d{4}-\d{2}-\d{2}$/.test(ledgerNextPaymentDue) &&
    ledgerNextPaymentDue > today
  ) {
    return { memberIsCurrent: true, nextPaymentDue: ledgerNextPaymentDue };
  }

  return { memberIsCurrent: linkSaysCurrent, nextPaymentDue: linkNextPaymentDue || undefined };
}
