import { NextResponse } from "next/server";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import { previewSponsoredApproval, SponsoredApprovalError } from "@/lib/sponsorship/approve-request";

interface RouteParams {
  params: Promise<{ id: string }>;
}

const FEE_STATUSES = ["unpaid", "paid", "waived"] as const;

/**
 * GET /api/returning-applications/[id]/sponsor-preview?paidThrough=YYYY-MM-DD&enrollmentFeeStatus=waived
 *
 * What approving this sponsor request would do, for the values the admin has
 * in the review sheet right now (not yet saved). Read-only: nothing is
 * created and Stripe is not called.
 */
export async function GET(request: Request, { params }: RouteParams) {
  try {
    let organizationId: string;
    try {
      organizationId = await getOrganizationId();
    } catch {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { id } = await params;
    const url = new URL(request.url);
    const paidThrough = url.searchParams.get("paidThrough");
    const fee = url.searchParams.get("enrollmentFeeStatus");

    const preview = await previewSponsoredApproval({
      organizationId,
      applicationId: id,
      values: {
        // Absent = use what is saved; present but empty = "never paid".
        ...(paidThrough !== null ? { paidThrough } : {}),
        ...(fee && (FEE_STATUSES as readonly string[]).includes(fee)
          ? { enrollmentFeeStatus: fee as (typeof FEE_STATUSES)[number] }
          : {}),
      },
    });

    return NextResponse.json({ success: true, preview });
  } catch (error) {
    if (error instanceof SponsoredApprovalError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Error previewing sponsor request:", error);
    return NextResponse.json({ error: "Failed to load the preview" }, { status: 500 });
  }
}
