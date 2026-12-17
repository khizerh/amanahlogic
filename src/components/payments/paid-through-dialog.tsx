"use client";

import { useEffect, useState } from "react";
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
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertCircle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { MemberWithMembership } from "@/lib/types";
import { formatDate } from "@/lib/utils/formatters";
import { planPaidThrough } from "@/lib/billing/paid-through";

interface PaidThroughDialogProps {
  member: MemberWithMembership | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}

function localToday(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

/** The day before a "YYYY-MM-DD" date. */
function dayBefore(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

export function PaidThroughDialog({ member, open, onOpenChange, onSaved }: PaidThroughDialogProps) {
  const [paidThrough, setPaidThrough] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const membership = member?.membership;
  const currentDue = membership?.nextPaymentDue || null;

  useEffect(() => {
    if (open) {
      setPaidThrough(currentDue ? dayBefore(currentDue) : "");
    }
  }, [open, currentDue]);

  if (!member || !membership) return null;

  const hasLiveSubscription =
    !!membership.stripeSubscriptionId &&
    (membership.subscriptionStatus === "active" || membership.subscriptionStatus === "trialing");
  const today = localToday();

  const plan = paidThrough ? planPaidThrough({ paidThrough, today, hasLiveSubscription }) : null;
  const unchanged = !!plan && plan.ok && plan.nextPaymentDue === currentDue;
  const becomesOverdue = !!plan && plan.ok && plan.nextPaymentDue <= today;

  const handleSave = async () => {
    if (!plan || !plan.ok || unchanged) return;
    setIsSaving(true);
    try {
      const res = await fetch("/api/memberships/paid-through", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ membershipId: membership.id, paidThrough }),
      });
      const result = await res.json();
      if (!res.ok) {
        throw new Error(result.error || "Failed to save");
      }
      toast.success(`Paid through ${formatDate(paidThrough)}`, {
        description: result.stripeUpdated
          ? `The card will be charged on ${formatDate(result.nextPaymentDue)}.`
          : `Next dues are owed on ${formatDate(result.nextPaymentDue)}.`,
      });
      onOpenChange(false);
      onSaved?.();
    } catch (error) {
      toast.error("Could not set the date", {
        description: error instanceof Error ? error.message : "Failed to save",
        duration: 10000,
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Set paid-through date</DialogTitle>
          <DialogDescription>
            The last day {member.firstName}&apos;s dues cover. The next dues are owed the day after.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="paid-through">Paid through</Label>
            <Input
              id="paid-through"
              type="date"
              value={paidThrough}
              onChange={(e) => setPaidThrough(e.target.value)}
            />
            <p className="text-sm text-muted-foreground">
              Currently: {currentDue ? `paid through ${formatDate(dayBefore(currentDue))}` : "no date set"}
            </p>
          </div>

          {plan && !plan.ok && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{plan.error}</AlertDescription>
            </Alert>
          )}

          {plan && plan.ok && !unchanged && (
            <div className="rounded-lg bg-muted/50 p-4 text-sm space-y-1">
              <p>
                <span className="text-muted-foreground">
                  {hasLiveSubscription ? "Card charged on" : "Next dues owed on"}
                </span>{" "}
                <span className="font-medium">{formatDate(plan.nextPaymentDue)}</span>
              </p>
              <p className="text-muted-foreground">
                {hasLiveSubscription
                  ? "Nothing is charged today. Auto-pay renews on this day from then on."
                  : "Nothing is charged. When they add a card, the first charge follows this date."}
              </p>
              <p className="text-muted-foreground">
                Months paid ({membership.paidMonths}) stay the same.
              </p>
            </div>
          )}

          {becomesOverdue && (
            <Alert>
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                That date has passed, so this member will show as past due and get overdue reminders.
              </AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={isSaving || !plan || !plan.ok || unchanged}>
            {isSaving ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Saving...
              </>
            ) : (
              "Save date"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
