/**
 * Due-date arithmetic shared by the ledger (settlePayment) and the card reader.
 *
 * The reader cases are from Nov 2026: three memberships that were already paid
 * ahead paid again at the reader, and their subscriptions were scheduled a
 * period from that day instead of from the ledger's due date. One family is set
 * to be charged a full year before the ledger says anything is owed.
 */

import { describe, it, expect } from "vitest";
import {
  addMonthsPreserveDay,
  dueDateToStripeTimestamp,
  nextDueDateAfterPayment,
  planReaderSubscriptionStart,
} from "../next-due-date";

describe("nextDueDateAfterPayment (what the ledger writes)", () => {
  const today = "2026-12-09";

  it.each([
    [1, "2025-02-15"],
    [6, "2025-07-15"],
    [12, "2026-01-15"],
  ])("moves an existing due date forward %i month(s)", (months, expected) => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: "2025-01-15", billingAnniversaryDay: 15, monthsCredited: months, today })
    ).toEqual({ nextPaymentDue: expected, newBillingAnniversaryDay: null });
  });

  it("uses the due date's own day when the membership has no billing day", () => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: "2027-03-01", billingAnniversaryDay: null, monthsCredited: 6, today })
    ).toEqual({ nextPaymentDue: "2027-09-01", newBillingAnniversaryDay: null });
  });

  it("clamps to the end of a shorter month", () => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: "2025-01-31", billingAnniversaryDay: null, monthsCredited: 1, today })
        .nextPaymentDue
    ).toBe("2025-02-28");
  });

  it("lands on the billing day when it differs from the due date's day", () => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: "2026-12-08", billingAnniversaryDay: 2, monthsCredited: 12, today })
        .nextPaymentDue
    ).toBe("2027-12-02");
  });

  it("starts a first payment's cycle today and records the billing day", () => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: null, billingAnniversaryDay: null, monthsCredited: 12, today })
    ).toEqual({ nextPaymentDue: "2027-12-09", newBillingAnniversaryDay: 9 });
  });

  it("caps a first payment's billing day at the 28th", () => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: null, billingAnniversaryDay: null, monthsCredited: 1, today: "2027-01-31" })
    ).toEqual({ nextPaymentDue: "2027-02-28", newBillingAnniversaryDay: 28 });
  });

  it("starts a first payment's cycle on an existing billing day (ACH clears days after setup)", () => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: null, billingAnniversaryDay: 6, monthsCredited: 12, today })
    ).toEqual({ nextPaymentDue: "2027-12-06", newBillingAnniversaryDay: null });
  });

  it("leaves the due date alone when no months are credited", () => {
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: "2026-03-15", billingAnniversaryDay: 15, monthsCredited: 0, today })
    ).toEqual({ nextPaymentDue: "2026-03-15", newBillingAnniversaryDay: null });
    expect(
      nextDueDateAfterPayment({ nextPaymentDue: null, billingAnniversaryDay: null, monthsCredited: 0, today })
    ).toEqual({ nextPaymentDue: null, newBillingAnniversaryDay: null });
  });

  it("throws on a due date that is not a date", () => {
    expect(() =>
      nextDueDateAfterPayment({ nextPaymentDue: "invalid-date", billingAnniversaryDay: null, monthsCredited: 1, today })
    ).toThrow(RangeError);
  });
});

describe("planReaderSubscriptionStart (first automatic charge after a reader payment)", () => {
  describe("a member who is paid up is charged when the ledger says dues are next owed", () => {
    it("paid through Nov 2027, pays a year at the reader in Nov 2026: charged Nov 2028, not Nov 2027", () => {
      expect(
        planReaderSubscriptionStart({
          nextPaymentDue: "2027-11-06",
          billingAnniversaryDay: 6,
          monthsCredited: 12,
          today: "2026-11-06",
        })
      ).toEqual({
        firstChargeDate: "2028-11-06",
        basis: "ledger",
        billingDayBeforeSettle: null,
        billingDayAfterSettle: null,
      });
    });

    it("paid through Feb 2027, pays a year at the reader in Nov 2026: charged Feb 2028, on the ledger's day", () => {
      const plan = planReaderSubscriptionStart({
        nextPaymentDue: "2027-02-15",
        billingAnniversaryDay: 15,
        monthsCredited: 12,
        today: "2026-11-27",
      });
      expect(plan.firstChargeDate).toBe("2028-02-15");
      expect(plan.basis).toBe("ledger");
      // The billing day stays the ledger's. Moving it to the 27th would shift the
      // ledger off the day Stripe charges at the next payment.
      expect(plan.billingDayBeforeSettle).toBeNull();
      expect(plan.billingDayAfterSettle).toBeNull();
    });

    it("due today counts as paid up", () => {
      expect(
        planReaderSubscriptionStart({
          nextPaymentDue: "2026-12-09",
          billingAnniversaryDay: 9,
          monthsCredited: 6,
          today: "2026-12-09",
        })
      ).toMatchObject({ firstChargeDate: "2027-06-09", basis: "ledger" });
    });

    it("follows the ledger where its billing day differs from its due date's day", () => {
      const input = { nextPaymentDue: "2027-02-20", billingAnniversaryDay: 2, monthsCredited: 12, today: "2026-12-09" };
      expect(nextDueDateAfterPayment(input).nextPaymentDue).toBe("2028-02-02");
      expect(planReaderSubscriptionStart(input)).toMatchObject({ firstChargeDate: "2028-02-02", basis: "ledger" });
    });
  });

  describe("a first payment starts the cycle on the day the card was tapped", () => {
    it("ignores the billing day left over from when the record was created", () => {
      const plan = planReaderSubscriptionStart({
        nextPaymentDue: null,
        billingAnniversaryDay: 2,
        monthsCredited: 12,
        today: "2026-12-09",
      });
      expect(plan).toEqual({
        firstChargeDate: "2027-12-09",
        basis: "first_payment",
        billingDayBeforeSettle: 9,
        billingDayAfterSettle: null,
      });
      // Once the route has saved that billing day, the ledger computes the same date.
      expect(
        nextDueDateAfterPayment({
          nextPaymentDue: null,
          billingAnniversaryDay: plan.billingDayBeforeSettle,
          monthsCredited: 12,
          today: "2026-12-09",
        }).nextPaymentDue
      ).toBe(plan.firstChargeDate);
    });

    it("tapped on the 31st: billed on the 28th, in step with the ledger", () => {
      expect(
        planReaderSubscriptionStart({
          nextPaymentDue: null,
          billingAnniversaryDay: null,
          monthsCredited: 1,
          today: "2027-01-31",
        })
      ).toEqual({
        firstChargeDate: "2027-02-28",
        basis: "first_payment",
        billingDayBeforeSettle: 28,
        billingDayAfterSettle: null,
      });
    });
  });

  describe("a member who was overdue is not charged sooner than a full period from today", () => {
    it("three months behind, pays a year: charged a year from today, past dues stay on the ledger", () => {
      const input = { nextPaymentDue: "2026-09-15", billingAnniversaryDay: 15, monthsCredited: 12, today: "2026-12-09" };
      const plan = planReaderSubscriptionStart(input);

      expect(plan).toEqual({
        firstChargeDate: "2027-12-09",
        basis: "full_period",
        billingDayBeforeSettle: null,
        billingDayAfterSettle: 9,
      });
      // The ledger only reaches Sep 2027: the three months show as owed until
      // the admin collects or waives them.
      expect(nextDueDateAfterPayment(input).nextPaymentDue).toBe("2027-09-15");
    });

    it("far behind and paying one month: charged next month, not in two days", () => {
      expect(
        planReaderSubscriptionStart({
          nextPaymentDue: "2026-03-15",
          billingAnniversaryDay: 15,
          monthsCredited: 1,
          today: "2026-12-09",
        })
      ).toMatchObject({ firstChargeDate: "2027-01-09", basis: "full_period" });
    });

    it("due yesterday is overdue", () => {
      expect(
        planReaderSubscriptionStart({
          nextPaymentDue: "2026-12-08",
          billingAnniversaryDay: 8,
          monthsCredited: 12,
          today: "2026-12-09",
        })
      ).toMatchObject({ firstChargeDate: "2027-12-09", basis: "full_period", billingDayAfterSettle: 9 });
    });
  });

  describe("a billing day that disagrees with the due date cannot pull the charge early", () => {
    it("a day overdue, but the ledger's billing day lands it past a full period: the ledger's date wins", () => {
      const input = { nextPaymentDue: "2026-12-08", billingAnniversaryDay: 15, monthsCredited: 1, today: "2026-12-09" };
      expect(nextDueDateAfterPayment(input).nextPaymentDue).toBe("2027-01-15");
      expect(planReaderSubscriptionStart(input)).toMatchObject({ firstChargeDate: "2027-01-15", basis: "ledger" });
    });

    it("due today, but the ledger's billing day lands it short of a full period: a full period wins", () => {
      const input = { nextPaymentDue: "2026-12-09", billingAnniversaryDay: 1, monthsCredited: 1, today: "2026-12-09" };
      expect(nextDueDateAfterPayment(input).nextPaymentDue).toBe("2027-01-01");
      expect(planReaderSubscriptionStart(input)).toEqual({
        firstChargeDate: "2027-01-09",
        basis: "full_period",
        billingDayBeforeSettle: null,
        billingDayAfterSettle: 9,
      });
    });
  });

  it("always charges on the later of the ledger's due date and a full period from today", () => {
    const todays = ["2026-01-31", "2026-02-28", "2026-06-15", "2026-11-06", "2026-12-09", "2027-12-31"];
    const dues = [null, "2025-11-30", "2026-03-15", "2026-06-15", "2026-12-08", "2026-12-09", "2027-02-15", "2027-11-06", "2028-01-31"];
    const billingDays = [null, 1, 6, 15, 28];
    const ymd = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

    let checked = 0;
    for (const today of todays) {
      for (const nextPaymentDue of dues) {
        for (const billingAnniversaryDay of billingDays) {
          for (const monthsCredited of [1, 6, 12]) {
            const plan = planReaderSubscriptionStart({ nextPaymentDue, billingAnniversaryDay, monthsCredited, today });

            // What the ledger will say once the payment is credited (the route
            // saves billingDayBeforeSettle first).
            const ledger = nextDueDateAfterPayment({
              nextPaymentDue,
              billingAnniversaryDay: plan.billingDayBeforeSettle ?? billingAnniversaryDay,
              monthsCredited,
              today,
            }).nextPaymentDue as string;
            // A full period from today (29th-31st taps start on the 28th).
            const [y, m, d] = today.split("-").map(Number);
            const tapDay = Math.min(d, 28);
            const fullPeriod = ymd(addMonthsPreserveDay(new Date(y, m - 1, tapDay), monthsCredited, tapDay));

            expect(plan.firstChargeDate).toBe(ledger >= fullPeriod ? ledger : fullPeriod);
            expect(plan.basis === "full_period").toBe(ledger < fullPeriod);

            // The ledger's billing day only moves when Stripe is not following the ledger.
            expect(plan.billingDayAfterSettle).toBe(plan.basis === "full_period" ? tapDay : null);
            expect(plan.billingDayBeforeSettle).toBe(nextPaymentDue === null ? tapDay : null);
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(todays.length * dues.length * billingDays.length * 3);
  });
});

describe("dueDateToStripeTimestamp", () => {
  it("is midnight UTC on the due date", () => {
    expect(dueDateToStripeTimestamp("2028-02-15")).toBe(Date.UTC(2028, 1, 15) / 1000);
    expect(new Date(dueDateToStripeTimestamp("2027-12-09") * 1000).toISOString()).toBe("2027-12-09T00:00:00.000Z");
  });

  it("rejects something that is not a date", () => {
    expect(() => dueDateToStripeTimestamp("soon")).toThrow(RangeError);
  });
});
