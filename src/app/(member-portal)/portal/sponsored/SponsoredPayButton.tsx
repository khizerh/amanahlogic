"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { CreditCard, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { getSponsoredSetupUrl } from "./actions";

/**
 * Opens the payment page for a sponsored member whose auto-pay is not running.
 * That page lists the total before anything is charged.
 */
export function SponsoredPayButton({ membershipId }: { membershipId: string }) {
  const [loading, setLoading] = useState(false);

  const handleClick = async () => {
    setLoading(true);
    try {
      const result = await getSponsoredSetupUrl(membershipId);
      if (result.success && result.url) {
        window.location.assign(result.url);
        return; // keep the spinner while the page changes
      }
      toast.error(result.error || "Could not open payment setup");
    } catch {
      toast.error("An error occurred. Please try again.");
    }
    setLoading(false);
  };

  return (
    <Button size="sm" onClick={handleClick} disabled={loading}>
      {loading ? (
        <>
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Opening...
        </>
      ) : (
        <>
          <CreditCard className="mr-2 h-4 w-4" />
          Review and pay
        </>
      )}
    </Button>
  );
}
