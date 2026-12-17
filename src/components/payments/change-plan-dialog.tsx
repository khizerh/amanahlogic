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
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { MemberWithMembership, Plan } from "@/lib/types";
import { formatCurrency } from "@/lib/utils/formatters";

interface ChangePlanDialogProps {
  member: MemberWithMembership | null;
  plans: Plan[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}

export function ChangePlanDialog({ member, plans, open, onOpenChange, onSaved }: ChangePlanDialogProps) {
  const [planId, setPlanId] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const membership = member?.membership;

  useEffect(() => {
    if (open && membership) setPlanId(membership.planId);
  }, [open, membership]);

  if (!member || !membership) return null;

  const frequency = membership.billingFrequency;
  const selected = plans.find((p) => p.id === planId);
  const hasChanges = !!selected && planId !== membership.planId;
  const hasLiveSubscription =
    !!membership.stripeSubscriptionId &&
    (membership.subscriptionStatus === "active" || membership.subscriptionStatus === "trialing");

  const handleSave = async () => {
    if (!hasChanges) return;
    setIsSaving(true);
    try {
      const res = await fetch(`/api/memberships/${membership.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId }),
      });
      const result = await res.json();
      if (!res.ok) {
        throw new Error(result.error || "Failed to change plan");
      }
      toast.success(`Plan changed to ${selected!.name}`, {
        description: result.stripeUpdated
          ? "Auto-pay charges the new amount from the next payment."
          : "A payment link sent earlier will charge the new amount.",
      });
      onOpenChange(false);
      onSaved?.();
    } catch (error) {
      toast.error("Could not change the plan", {
        description: error instanceof Error ? error.message : "Failed to change plan",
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
          <DialogTitle>Change plan</DialogTitle>
          <DialogDescription>
            {member.firstName} is billed {frequency === "biannual" ? "twice a year" : frequency === "annual" ? "once a year" : "monthly"}.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Plan</Label>
            <Select value={planId} onValueChange={setPlanId}>
              <SelectTrigger>
                <SelectValue placeholder="Select a plan" />
              </SelectTrigger>
              <SelectContent>
                {plans.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name} · {formatCurrency(p.pricing[frequency] || 0)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {hasChanges && (
            <p className="text-sm text-muted-foreground">
              {hasLiveSubscription
                ? "The new amount applies from the next automatic payment. Nothing is charged or refunded today, and the billing date stays the same."
                : "Nothing is charged. Past payments keep the months they were credited."}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={isSaving || !hasChanges}>
            {isSaving ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Saving...
              </>
            ) : (
              "Change plan"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
