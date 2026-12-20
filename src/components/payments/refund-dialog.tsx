"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { planRefund } from "@/lib/billing/refund-plan";

export interface RefundablePayment {
  id: string;
  method: string;
  type: string;
  totalCharged: number;
  amount: number;
  monthsCredited: number;
  refundedAmount?: number;
}

interface RefundDialogProps {
  payment: RefundablePayment;
  memberName?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a refund (or a record correction) so the page can reload. */
  onDone: () => void;
}

const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Refund a payment from the admin. Shows what will happen before anything
 * moves, using the same rules the server applies.
 */
export function RefundDialog({ payment, memberName, open, onOpenChange, onDone }: RefundDialogProps) {
  const charged = payment.totalCharged || payment.amount;
  const alreadyCents = Math.round((payment.refundedAmount || 0) * 100);
  const leftCents = Math.round(charged * 100) - alreadyCents;
  const isStripe = payment.method === "stripe";

  const [amount, setAmount] = useState((leftCents / 100).toFixed(2));
  const [months, setMonths] = useState<string>("");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const amountNumber = amount.trim() === "" ? NaN : Number(amount);
  const monthsNumber = months.trim() === "" ? null : Number(months);
  const plan = planRefund({
    totalCharged: charged,
    alreadyRefundedCents: alreadyCents,
    amount: amountNumber,
    monthsCredited: payment.monthsCredited,
    takeBackMonths: monthsNumber,
    // The dialog only needs the amounts and the month count; the server works out the dates.
    membership: { paidMonths: 0, nextPaymentDue: null },
  });

  const handleRefund = async () => {
    if (!plan.ok || submitting) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/payments/${payment.id}/refund`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: plan.refundCents / 100,
          takeBackMonths: plan.takeBackMonths,
          reason: reason.trim() || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        toast.error(body.error || "The refund did not go through");
        return;
      }
      const refund = body.refund as { refundedCents: number; warning?: string; stripeRefundId: string | null };
      if (refund.warning) {
        toast.warning(refund.refundedCents > 0 ? "Refunded, with something to check" : "Nothing new was refunded", {
          description: refund.warning,
          duration: 20000,
        });
      } else {
        toast.success(`${usd(refund.refundedCents)} refunded`, {
          description: isStripe
            ? "It goes back to the member's card or bank in 5 to 10 business days."
            : "Recorded. Remember to hand the money back to the member.",
        });
      }
      onOpenChange(false);
      onDone();
    } catch {
      toast.error("The refund did not go through. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Refund payment</DialogTitle>
          <DialogDescription>
            {memberName ? `${memberName} paid ` : "Paid "}
            {usd(Math.round(charged * 100))}
            {alreadyCents > 0 ? `; ${usd(alreadyCents)} was already refunded.` : "."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="refund-amount">Amount to refund</Label>
            <Input
              id="refund-amount"
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0.01"
              max={(leftCents / 100).toFixed(2)}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">Up to {usd(leftCents)}. Change it for a partial refund.</p>
          </div>

          {payment.monthsCredited > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="refund-months">Months to take back</Label>
              <Input
                id="refund-months"
                type="number"
                inputMode="numeric"
                step="1"
                min="0"
                max={payment.monthsCredited}
                placeholder={plan.ok ? String(plan.takeBackMonths) : "0"}
                value={months}
                onChange={(e) => setMonths(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                This payment added {payment.monthsCredited} month{payment.monthsCredited === 1 ? "" : "s"}. Taking
                months back lowers their paid months and moves their next due date earlier. Leave blank for all of
                them on a full refund, none on a partial one.
              </p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="refund-reason">Reason (optional)</Label>
            <Input
              id="refund-reason"
              value={reason}
              maxLength={300}
              onChange={(e) => setReason(e.target.value)}
              placeholder="For example: charged twice"
            />
          </div>

          <div className="rounded-md border px-3 py-2 text-sm space-y-1">
            {plan.ok ? (
              <>
                <p>
                  <strong>{usd(plan.refundCents)}</strong>{" "}
                  {isStripe
                    ? "goes back to the member's card or bank, and is taken out of the masjid's Stripe balance."
                    : "is recorded as refunded. This was not a card payment, so you hand the money back yourself."}
                </p>
                <p className="text-muted-foreground">
                  {plan.isFull ? "The payment will show as Refunded." : "The payment stays Completed with the refund noted."}
                  {plan.takeBackMonths > 0
                    ? ` ${plan.takeBackMonths} month${plan.takeBackMonths === 1 ? " is" : "s are"} taken back.`
                    : payment.monthsCredited > 0
                      ? " Their paid months are not changed."
                      : ""}
                  {plan.isFull && payment.type === "enrollment_fee" ? " Their enrollment fee becomes unpaid again." : ""}
                </p>
                {isStripe && (
                  <p className="text-muted-foreground">
                    Card processing fees are not returned by Stripe. This does not stop auto-pay.
                  </p>
                )}
              </>
            ) : (
              <p className="text-destructive">{plan.error}</p>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={handleRefund} disabled={!plan.ok || submitting}>
            {submitting ? "Refunding..." : plan.ok ? `Refund ${usd(plan.refundCents)}` : "Refund"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
