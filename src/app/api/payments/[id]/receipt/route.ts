import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getOrganizationId } from "@/lib/auth/get-organization-id";
import { sendPaymentReceiptEmail } from "@/lib/email/send-payment-receipt";

interface RouteParams {
  params: Promise<{ id: string }>;
}

const fullName = (m: { first_name: string; middle_name: string | null; last_name: string }) =>
  [m.first_name, m.middle_name, m.last_name].filter(Boolean).join(" ");

/**
 * POST /api/payments/[id]/receipt
 *
 * Emails the receipt for a completed payment: the same email that goes out
 * automatically when a payment settles (see settlePayment). It goes to the
 * member, or to whoever pays for them when the member has no email.
 */
export async function POST(_request: Request, { params }: RouteParams) {
  try {
    let organizationId: string;
    try {
      organizationId = await getOrganizationId();
    } catch {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }
    const { id } = await params;
    const supabase = await createClient();

    const { data: payment, error } = await supabase
      .from("payments")
      .select(
        "id, organization_id, member_id, membership_id, status, amount, total_charged, invoice_number, period_label, method, stripe_payment_method_type, paid_at, created_at"
      )
      .eq("id", id)
      .eq("organization_id", organizationId)
      .maybeSingle();
    if (error) throw error;
    if (!payment) return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    if (payment.status !== "completed") {
      return NextResponse.json({ error: "A receipt can only be sent for a completed payment." }, { status: 400 });
    }

    const [{ data: member }, { data: org }, { data: membership }] = await Promise.all([
      supabase
        .from("members")
        .select("email, first_name, middle_name, last_name, preferred_language")
        .eq("id", payment.member_id)
        .eq("organization_id", organizationId)
        .maybeSingle(),
      supabase.from("organizations").select("timezone").eq("id", organizationId).maybeSingle(),
      supabase
        .from("memberships")
        .select("payer_member_id")
        .eq("id", payment.membership_id)
        .eq("organization_id", organizationId)
        .maybeSingle(),
    ]);
    if (!member) return NextResponse.json({ error: "Member not found" }, { status: 404 });

    const methodLabel =
      payment.method === "stripe"
        ? payment.stripe_payment_method_type === "us_bank_account"
          ? "Bank Transfer (ACH)"
          : "Credit Card"
        : payment.method === "zelle"
          ? "Zelle"
          : payment.method === "check"
            ? "Check"
            : payment.method === "cash"
              ? "Cash"
              : payment.method || "Other";

    const receipt = {
      memberId: payment.member_id as string,
      organizationId,
      amount: `$${Number(payment.total_charged ?? payment.amount).toFixed(2)}`,
      paymentDate: new Intl.DateTimeFormat("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
        timeZone: org?.timezone || "America/Los_Angeles",
      }).format(new Date(payment.paid_at || payment.created_at)),
      paymentMethod: methodLabel,
      invoiceNumber: payment.invoice_number || undefined,
      periodLabel: payment.period_label || undefined,
    };

    let to: string;
    let result;
    if (member.email) {
      to = member.email;
      result = await sendPaymentReceiptEmail({
        ...receipt,
        to,
        memberName: fullName(member),
        language: (member.preferred_language as "en" | "fa") || "en",
      });
    } else {
      // No email of their own: the receipt goes to whoever pays for them.
      const { data: payer } = membership?.payer_member_id
        ? await supabase
            .from("members")
            .select("email, first_name, middle_name, last_name, preferred_language")
            .eq("id", membership.payer_member_id)
            .eq("organization_id", organizationId)
            .maybeSingle()
        : { data: null };
      if (!payer?.email) {
        return NextResponse.json(
          { error: "This member has no email address, and nobody with an email pays for them." },
          { status: 400 }
        );
      }
      to = payer.email;
      result = await sendPaymentReceiptEmail({
        ...receipt,
        to,
        memberName: fullName(payer),
        language: (payer.preferred_language as "en" | "fa") || "en",
        payingForName: fullName(member),
      });
    }

    if (!result.success) {
      return NextResponse.json({ error: result.error || "The email could not be sent." }, { status: 502 });
    }
    return NextResponse.json({ success: true, sentTo: to });
  } catch (error) {
    console.error("Error emailing receipt:", error);
    return NextResponse.json({ error: "Failed to send the receipt" }, { status: 500 });
  }
}
