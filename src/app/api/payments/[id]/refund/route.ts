import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import { refundPayment, RefundError } from "@/lib/billing/refund-payment";

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/payments/[id]/refund
 * Body: { amount?: number, takeBackMonths?: number, reason?: string }
 *
 * Refunds a payment. A Stripe payment is refunded in Stripe with the transfer
 * to the organization reversed; a cash / check / Zelle payment is only marked.
 */
export async function POST(request: Request, { params }: RouteParams) {
  try {
    let organizationId: string;
    try {
      organizationId = await getOrganizationId();
    } catch {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    // A refund moves money: it needs a real signed-in admin, not just an organization.
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const { id } = await params;
    const body = ((await request.json().catch(() => null)) ?? {}) as {
      amount?: unknown;
      takeBackMonths?: unknown;
      reason?: unknown;
    };

    if (body.amount !== undefined && body.amount !== null && typeof body.amount !== "number") {
      return NextResponse.json({ error: "Enter a valid refund amount." }, { status: 400 });
    }
    if (
      body.takeBackMonths !== undefined &&
      body.takeBackMonths !== null &&
      typeof body.takeBackMonths !== "number"
    ) {
      return NextResponse.json({ error: "Months to take back must be a whole number." }, { status: 400 });
    }

    const result = await refundPayment({
      organizationId,
      paymentId: id,
      amount: (body.amount as number | null | undefined) ?? null,
      takeBackMonths: (body.takeBackMonths as number | null | undefined) ?? null,
      reason: typeof body.reason === "string" ? body.reason : null,
      refundedBy: user.email ?? null,
    });

    return NextResponse.json({ success: true, refund: result });
  } catch (error) {
    if (error instanceof RefundError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Error refunding payment:", error);
    return NextResponse.json({ error: "Failed to refund the payment" }, { status: 500 });
  }
}
