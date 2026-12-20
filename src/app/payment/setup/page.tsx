import { createServiceRoleClient } from "@/lib/supabase/server";
import { stripe } from "@/lib/stripe";
import { resolvePlatformFee } from "@/lib/billing/platform-fee";
import { calculateFees, enrollmentPassesFeesFromMetadata } from "@/lib/stripe";
import { quoteArrears } from "@/lib/billing/setup-link";
import { resolveSetupSchedule } from "@/lib/billing/next-due-date";
import { getTodayInOrgTimezone } from "@/lib/billing/invoice-generator";
import { quoteAwaitingSponsored } from "@/lib/billing/sponsored-autopay";
import type { PlatformFees, BillingFrequency, Membership, PlatformFeeDiscounts } from "@/lib/types";
import { SetupClient, type SponsoredLine } from "./SetupClient";
import { Card, CardContent } from "@/components/ui/card";
import { XCircle } from "lucide-react";

interface PageProps {
  searchParams: Promise<{ [key: string]: string | undefined }>;
}

export default async function PaymentSetupPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const setupIntentId = params.setup_intent;
  const clientSecret = params.setup_intent_client_secret;

  if (!setupIntentId || !clientSecret) {
    return <ErrorPage message="Invalid payment link. Please contact your administrator for a new link." />;
  }

  if (!stripe) {
    return <ErrorPage message="Payment system is not configured. Please contact support." />;
  }

  // Validate the SetupIntent with Stripe
  let setupIntent;
  try {
    setupIntent = await stripe.setupIntents.retrieve(setupIntentId, { expand: ["customer"] });
  } catch {
    return <ErrorPage message="This payment link is no longer valid. Please contact your administrator for a new link." />;
  }

  if (setupIntent.status === "succeeded") {
    return <ErrorPage message="This payment setup has already been completed. Your card is on file and your subscription is active." isCompleted />;
  }

  if (setupIntent.status === "canceled") {
    return <ErrorPage message="This payment link has been canceled. Please contact your administrator for a new link." />;
  }

  const metadata = setupIntent.metadata;
  if (!metadata?.membership_id || !metadata?.organization_id) {
    return <ErrorPage message="This payment link is missing required information. Please contact your administrator." />;
  }

  // Load membership, plan, and organization data
  const supabase = createServiceRoleClient();

  const [{ data: membership }, { data: org }] = await Promise.all([
    supabase
      .from("memberships")
      .select("*, plan:plans(*)")
      .eq("id", metadata.membership_id)
      .single(),
    supabase
      .from("organizations")
      .select("id, name, platform_fees, pass_fees_to_member, pass_fees_on_enrollment, platform_fee_discounts, timezone")
      .eq("id", metadata.organization_id)
      .single(),
  ]);

  if (!membership || !org) {
    return <ErrorPage message="Could not find your membership details. Please contact your administrator." />;
  }

  const plan = Array.isArray(membership.plan) ? membership.plan[0] : membership.plan;
  const planName = metadata.plan_name || plan?.name || "Membership";
  const billingFrequency = metadata.billing_frequency || membership.billing_frequency || "monthly";
  const passFeesToMember = metadata.pass_fees_to_member === "true";

  // Check if member is current (already paid through a future date)
  // The ledger's date wins over the copy the link was sent with (same rule the
  // webhook applies when the card is saved).
  const { memberIsCurrent, nextPaymentDue } = resolveSetupSchedule({
    ledgerNextPaymentDue: membership.next_payment_due as string | null,
    linkSaysCurrent: metadata.member_is_current === "true",
    linkNextPaymentDue: metadata.next_payment_due,
    today: getTodayInOrgTimezone(org.timezone || "America/Los_Angeles"),
  });

  // Calculate current amounts from plan pricing
  let baseDuesAmount: number;
  switch (billingFrequency) {
    case "biannual":
      baseDuesAmount = plan?.pricing?.biannual || 0;
      break;
    case "annual":
      baseDuesAmount = plan?.pricing?.annual || 0;
      break;
    default:
      baseDuesAmount = plan?.pricing?.monthly || 0;
  }

  const duesAmountCents = Math.round(baseDuesAmount * 100);
  const feeContext = {
    platformFees: org.platform_fees as PlatformFees | null,
    platformFeeDiscounts: org.platform_fee_discounts as PlatformFeeDiscounts | null,
    payerMemberId: (membership.payer_member_id as string | null) ?? metadata.payer_member_id ?? null,
    payerRelationship: membership.payer_relationship as string | null,
  };
  const platformFeeDollars = resolvePlatformFee(feeContext, billingFrequency as BillingFrequency);
  const duesFees = calculateFees(duesAmountCents, platformFeeDollars, passFeesToMember);
  const displayDues = memberIsCurrent ? 0 : duesFees.chargeAmountCents / 100;

  // Enrollment fee — platform fee applies to dues only, so it's excluded here.
  // Stripe gross-up follows the flag frozen in metadata (same as the webhook).
  const enrollmentFeeAmountCents = parseInt(metadata.enrollment_fee_amount_cents || "0", 10);
  let displayEnrollmentFee: number | undefined;
  if (enrollmentFeeAmountCents > 0 && !memberIsCurrent) {
    const enrollmentFees = calculateFees(
      enrollmentFeeAmountCents,
      0,
      enrollmentPassesFeesFromMetadata(metadata, {
        passFeesToMember: org.pass_fees_to_member,
        passFeesOnEnrollment: org.pass_fees_on_enrollment,
      })
    );
    displayEnrollmentFee = enrollmentFees.chargeAmountCents / 100;
  }

  // Past dues. Links sent before this existed carry no arrears_months and
  // collect nothing extra; otherwise the admin-approved count is clamped to
  // what is owed right now (the webhook applies the same rule when charging).
  let displayArrears: { amount: number; months: number; period: string } | undefined;
  if (!memberIsCurrent && metadata.arrears_months !== undefined) {
    const arrears = quoteArrears({
      membership: {
        nextPaymentDue: membership.next_payment_due,
        payerMemberId: feeContext.payerMemberId,
        payerRelationship: feeContext.payerRelationship as Membership["payerRelationship"],
      },
      plan: { pricing: plan?.pricing ?? { monthly: 0, biannual: 0, annual: 0 } },
      org: {
        platformFees: org.platform_fees as PlatformFees,
        platformFeeDiscounts: feeContext.platformFeeDiscounts ?? {},
        passFeesToMember,
        timezone: org.timezone || "America/Los_Angeles",
      },
      requestedMonths: parseInt(metadata.arrears_months, 10),
    });
    if (arrears.arrearsMonths > 0) {
      displayArrears = {
        amount: arrears.chargeAmountCents / 100,
        months: arrears.arrearsMonths,
        period: arrears.periodLabel,
      };
    }
  }

  const frequencyLabel = (frequency: string) =>
    frequency === "monthly" ? "monthly" : frequency === "biannual" ? "every 6 months" : "annually";
  const frequencyText = frequencyLabel(billingFrequency);

  // Members this card holder is the assigned payer for whose auto-pay has not
  // started yet. Saving the card starts them too (the webhook does it), so they
  // are listed here with what each will be charged and when.
  const cardHolderMemberId = metadata.payer_member_id || metadata.member_id;
  const customer = typeof setupIntent.customer === "object" ? setupIntent.customer : null;
  const customerMemberId = customer && !customer.deleted ? customer.metadata?.member_id : undefined;
  let alsoStarting: SponsoredLine[] = [];
  if (cardHolderMemberId && (!customerMemberId || customerMemberId === cardHolderMemberId)) {
    try {
      const quotes = await quoteAwaitingSponsored({
        organizationId: org.id,
        payerMemberId: cardHolderMemberId,
        excludeMembershipId: metadata.membership_id,
        org: {
          platformFees: org.platform_fees as PlatformFees,
          platformFeeDiscounts: (org.platform_fee_discounts as PlatformFeeDiscounts | null) ?? {},
          passFeesToMember: !!org.pass_fees_to_member,
        },
        client: supabase,
      });
      alsoStarting = quotes.map((q) => ({
        membershipId: q.membershipId,
        name: q.memberName,
        planName: q.planName,
        frequency: frequencyLabel(q.quote.billingFrequency),
        amount: q.quote.chargeAmountCents / 100,
        firstChargeOn: q.quote.firstChargeOn,
      }));
    } catch (err) {
      // Still take the card: refusing it here would block the member's own
      // setup over a display lookup. Logged because in that case sponsored
      // members can start without having been listed on this page.
      console.error("[PaymentSetup] Could not list sponsored members awaiting this card:", err);
    }
  }

  const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  if (!publishableKey) {
    return <ErrorPage message="Payment system is not properly configured. Please contact support." />;
  }

  return (
    <SetupClient
      clientSecret={clientSecret}
      publishableKey={publishableKey}
      organizationName={org.name}
      planName={planName}
      duesAmount={displayDues}
      enrollmentFee={displayEnrollmentFee}
      arrears={displayArrears}
      billingFrequency={frequencyText}
      nextPaymentDue={nextPaymentDue}
      alsoStarting={alsoStarting}
      payingForName={metadata.payer_for_member_name || undefined}
    />
  );
}

function ErrorPage({ message, isCompleted }: { message: string; isCompleted?: boolean }) {
  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
      <Card className="max-w-md w-full">
        <CardContent className="pt-6">
          <div className="text-center space-y-4">
            <div className={`mx-auto w-16 h-16 ${isCompleted ? "bg-green-100" : "bg-red-100"} rounded-full flex items-center justify-center`}>
              <XCircle className={`w-10 h-10 ${isCompleted ? "text-green-600" : "text-red-600"}`} />
            </div>
            <h1 className="text-2xl font-bold text-gray-900">
              {isCompleted ? "Already Completed" : "Payment Link Error"}
            </h1>
            <p className="text-gray-600">{message}</p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
