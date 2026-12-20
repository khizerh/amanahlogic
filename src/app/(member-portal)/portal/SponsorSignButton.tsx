"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { FileSignature, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { startSponsoredAgreementSigning } from "./actions";

/**
 * Opens the membership agreement for a member this sponsor pays for, to be
 * signed on that member's behalf.
 */
export function SponsorSignButton({ membershipId, memberFirstName }: { membershipId: string; memberFirstName: string }) {
  const [loading, setLoading] = useState(false);

  const handleClick = async () => {
    setLoading(true);
    try {
      const result = await startSponsoredAgreementSigning(membershipId);
      if (result.success && result.url) {
        window.location.assign(result.url);
        return; // keep the spinner while the page changes
      }
      toast.error(result.error || "Could not open the agreement");
    } catch {
      toast.error("An error occurred. Please try again.");
    }
    setLoading(false);
  };

  return (
    <Button variant="outline" size="sm" onClick={handleClick} disabled={loading}>
      {loading ? (
        <>
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Opening...
        </>
      ) : (
        <>
          <FileSignature className="mr-2 h-4 w-4" />
          Sign agreement for {memberFirstName}
        </>
      )}
    </Button>
  );
}
