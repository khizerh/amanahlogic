import "server-only";

import Stripe from "stripe";
import type { PlatformFees, BillingFrequency, PaymentMethodDetails } from "@/lib/types";

// Initialize Stripe client
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;

// PINNED API VERSION - DO NOT CHANGE
// See: https://docs.stripe.com/changelog#2026-02-25.clover
export const stripe = stripeSecretKey
  ? new Stripe(stripeSecretKey, {
      apiVersion: "2026-02-25.clover",
    })
  : null;

/**
 * Check if Stripe is configured
 */
export function isStripeConfigured(): boolean {
  return stripe !== null;
}

/**
 * Get or create a Stripe customer for a member
 *
 * IMPORTANT: Customer lookup is scoped to organization to prevent cross-org issues.
 * We search by membership_id in metadata first, then fallback to email within same org.
 */
export async function getOrCreateStripeCustomer(params: {
  memberId: string;
  membershipId: string;
  email?: string;
  name: string;
  organizationId: string;
}): Promise<string> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const { memberId, membershipId, email, name, organizationId } = params;

  // First, search for existing customer by membership_id metadata (most reliable)
  const customersByMembership = await stripe.customers.search({
    query: `metadata["membership_id"]:"${membershipId}"`,
    limit: 1,
  });

  if (customersByMembership.data.length > 0) {
    const customer = customersByMembership.data[0];
    // Verify it's the same org (safety check)
    if (customer.metadata?.organization_id === organizationId) {
      return customer.id;
    }
    // Different org - don't reuse, fall through to create new
    console.warn(`[Stripe] Customer ${customer.id} has different org, creating new customer`);
  }

  // Second, search by organization_id + member_id (cross-membership same member)
  const customersByMember = await stripe.customers.search({
    query: `metadata["organization_id"]:"${organizationId}" AND metadata["member_id"]:"${memberId}"`,
    limit: 1,
  });

  if (customersByMember.data.length > 0) {
    const customer = customersByMember.data[0];
    // Update metadata to include current membership
    await stripe.customers.update(customer.id, {
      metadata: {
        member_id: memberId,
        membership_id: membershipId,
        organization_id: organizationId,
      },
    });
    return customer.id;
  }

  // No existing customer found - create new one
  const customer = await stripe.customers.create({
    email,
    name,
    metadata: {
      member_id: memberId,
      membership_id: membershipId,
      organization_id: organizationId,
    },
  });

  return customer.id;
}

/**
 * Create a Stripe Customer Portal session
 */
export async function createCustomerPortalSession(params: {
  customerId: string;
  returnUrl: string;
}): Promise<{ url: string }> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const { customerId, returnUrl } = params;

  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: returnUrl,
  });

  return { url: session.url };
}

/**
 * Create a Stripe subscription for membership dues.
 *
 * Shared helper used by both:
 * 1. The setup_intent.succeeded webhook (after member/payer completes payment setup)
 * 2. The payer assignment route (when payer already has a card on file)
 *
 * Handles: fee calculation, interval mapping, price creation, Connect transfer_data,
 * application_fee_percent, trial_end, and metadata.
 */
export async function createMembershipSubscription(params: {
  customerId: string;
  paymentMethodId: string;
  membershipId: string;
  memberId: string;
  organizationId: string;
  planName: string;
  duesAmountCents: number;
  billingFrequency: StripeBillingFrequency;
  passFeesToMember: boolean;
  platformFeeDollars: number;
  stripeConnectAccountId?: string;
  stripeConnectOnboarded?: boolean;
  trialEnd?: number;
  payerMemberId?: string;
  payerForMemberName?: string;
}): Promise<{ subscription: Stripe.Subscription; price: Stripe.Price; fees: FeeCalculation }> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const {
    customerId,
    paymentMethodId,
    membershipId,
    memberId,
    organizationId,
    planName,
    duesAmountCents,
    billingFrequency,
    passFeesToMember,
    platformFeeDollars,
    stripeConnectAccountId,
    stripeConnectOnboarded,
    trialEnd,
    payerMemberId,
    payerForMemberName,
  } = params;

  // Calculate fees
  const fees = calculateFees(duesAmountCents, platformFeeDollars, passFeesToMember);

  // Determine Stripe interval
  let interval: "month" | "year" = "month";
  let intervalCount = 1;
  switch (billingFrequency) {
    case "monthly":
      interval = "month";
      intervalCount = 1;
      break;
    case "biannual":
      interval = "month";
      intervalCount = 6;
      break;
    case "annual":
      interval = "year";
      intervalCount = 1;
      break;
  }

  // Product name includes beneficiary name when payer scenario
  const productName = payerForMemberName
    ? `${planName || "Membership"} Dues - ${payerForMemberName}`
    : `${planName || "Membership"} Dues`;

  // Create price
  const price = await stripe.prices.create({
    currency: "usd",
    unit_amount: fees.chargeAmountCents,
    recurring: {
      interval,
      interval_count: intervalCount,
    },
    product_data: {
      name: productName,
    },
  });

  // Build subscription parameters
  const subscriptionParams: Stripe.SubscriptionCreateParams = {
    customer: customerId,
    default_payment_method: paymentMethodId,
    items: [{ price: price.id }],
    metadata: {
      membership_id: membershipId,
      member_id: memberId,
      organization_id: organizationId,
      billing_frequency: billingFrequency,
      ...(payerMemberId && { payer_member_id: payerMemberId }),
    },
  };

  // Defer first charge if trial_end specified
  if (trialEnd) {
    const minTrialEnd = Math.floor(Date.now() / 1000) + 48 * 3600;
    if (trialEnd > minTrialEnd) {
      subscriptionParams.trial_end = trialEnd;
    }
  }

  // Add Connect transfer_data if org has a connected account
  if (stripeConnectAccountId && stripeConnectOnboarded !== false) {
    subscriptionParams.transfer_data = {
      destination: stripeConnectAccountId,
    };
    if (fees.chargeAmountCents > 0) {
      subscriptionParams.application_fee_percent =
        Math.ceil((fees.applicationFeeCents / fees.chargeAmountCents) * 10000) / 100;
    }
  }

  const subscription = await stripe.subscriptions.create(subscriptionParams);

  return { subscription, price, fees };
}

/**
 * Create a Stripe SetupIntent for collecting a payment method.
 *
 * Unlike Checkout Sessions, SetupIntents have NO expiration. The returned proxy
 * URL points to our self-hosted /payment/setup page which loads Stripe Elements
 * using the client secret.
 */
export async function createSetupIntent(params: {
  customerId: string;
  membershipId: string;
  memberId: string;
  organizationId: string;
  planName: string;
  duesAmountCents: number;
  enrollmentFeeAmountCents: number;
  billingFrequency: StripeBillingFrequency;
  passFeesToMember: boolean;
  /**
   * Whether the enrollment fee is grossed up for Stripe fees. Defaults to
   * passFeesToMember. Frozen into metadata so the setup page and the webhook
   * quote and charge the same amount even if the org setting changes later.
   */
  passFeesOnEnrollment?: boolean;
  stripeConnectAccountId?: string;
  memberIsCurrent?: boolean;
  nextPaymentDue?: string;
  payerMemberId?: string;
  payerForMemberName?: string;
  /**
   * Whole months of past dues the admin approved for collection when the card
   * is saved (see src/lib/billing/arrears.ts). The webhook re-derives what is
   * owed at charge time and never collects more than that, so this is a cap
   * the admin can only lower, not a trusted amount.
   */
  arrearsMonths?: number;
}): Promise<{ setupIntentId: string; clientSecret: string; url: string }> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const {
    customerId,
    membershipId,
    memberId,
    organizationId,
    planName,
    duesAmountCents,
    enrollmentFeeAmountCents,
    billingFrequency,
    passFeesToMember,
    passFeesOnEnrollment = passFeesToMember,
    stripeConnectAccountId,
    memberIsCurrent,
    nextPaymentDue,
    payerMemberId,
    payerForMemberName,
    arrearsMonths,
  } = params;

  const setupIntent = await stripe.setupIntents.create({
    customer: customerId,
    usage: "off_session",
    automatic_payment_methods: { enabled: true },
    metadata: {
      membership_id: membershipId,
      member_id: memberId,
      organization_id: organizationId,
      plan_name: planName,
      dues_amount_cents: String(duesAmountCents),
      enrollment_fee_amount_cents: String(enrollmentFeeAmountCents),
      billing_frequency: billingFrequency,
      pass_fees_to_member: String(passFeesToMember),
      enrollment_pass_fees: String(passFeesOnEnrollment),
      ...(stripeConnectAccountId && { stripe_connect_account_id: stripeConnectAccountId }),
      ...(memberIsCurrent && { member_is_current: "true" }),
      ...(nextPaymentDue && { next_payment_due: nextPaymentDue }),
      ...(payerMemberId && { payer_member_id: payerMemberId }),
      ...(payerForMemberName && { payer_for_member_name: payerForMemberName }),
      ...(arrearsMonths !== undefined && { arrears_months: String(arrearsMonths) }),
    },
  });

  if (!setupIntent.client_secret) {
    throw new Error("Failed to create SetupIntent client secret");
  }

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000";
  const url = `${baseUrl}/payment/setup?setup_intent=${setupIntent.id}&setup_intent_client_secret=${setupIntent.client_secret}`;

  return {
    setupIntentId: setupIntent.id,
    clientSecret: setupIntent.client_secret,
    url,
  };
}

/**
 * Cancel a SetupIntent (e.g. when admin changes billing frequency after link was sent).
 * Silently succeeds if the SetupIntent is already canceled, consumed, or expired.
 */
export async function cancelSetupIntent(setupIntentId: string): Promise<boolean> {
  if (!stripe) throw new Error("Stripe is not configured");

  try {
    await stripe.setupIntents.cancel(setupIntentId);
    return true;
  } catch (error) {
    // SetupIntent already canceled, succeeded, or otherwise non-cancelable — that's fine
    if (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      (error.message.includes("cannot be canceled") ||
       error.message.includes("has already been"))
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Check if a Stripe error is a configuration error (portal not set up)
 */
export function isStripeConfigurationError(error: unknown): boolean {
  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    return error.message.includes("configuration") || error.message.includes("portal");
  }
  return false;
}

/**
 * Check if a Stripe error is a resource missing error (customer not found)
 */
export function isStripeResourceMissingError(error: unknown): boolean {
  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    return error.message.includes("No such customer") || error.code === "resource_missing";
  }
  return false;
}

/**
 * Billing frequency type for Stripe subscriptions
 */
type StripeBillingFrequency = "monthly" | "biannual" | "annual";

/**
 * Create a Stripe Checkout Session for subscription setup
 *
 * IMPORTANT: Respects the membership's billing frequency.
 * - monthly: Bills every month
 * - biannual: Bills every 6 months
 * - annual: Bills every 12 months
 */
export async function createSubscriptionCheckoutSession(params: {
  customerId: string;
  priceAmountCents: number;
  membershipId: string;
  memberId: string;
  organizationId: string;
  successUrl: string;
  cancelUrl: string;
  billingAnchorDay?: number;
  billingFrequency?: StripeBillingFrequency;
  planName?: string;
  /** Optional override for the line item name (defaults to "{planName} Dues") */
  lineItemName?: string;
  /** Optional override for the line item description (defaults to interval description) */
  lineItemDescription?: string;
  /** Optional Connect params for destination charges */
  connectParams?: ConnectParams;
  /** Optional enrollment fee to add as one-time charge on first invoice */
  enrollmentFee?: {
    amountCents: number;
    description?: string;
  };
}): Promise<{ url: string; sessionId: string }> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const {
    customerId,
    priceAmountCents,
    membershipId,
    memberId,
    organizationId,
    successUrl,
    cancelUrl,
    billingFrequency = "monthly",
    planName = "Membership",
    lineItemName,
    lineItemDescription,
    connectParams,
    enrollmentFee,
  } = params;

  // Determine Stripe interval based on billing frequency
  let interval: "month" | "year" = "month";
  let intervalCount = 1;
  let defaultDescription = "Monthly membership dues";

  switch (billingFrequency) {
    case "monthly":
      interval = "month";
      intervalCount = 1;
      defaultDescription = "Monthly membership dues";
      break;
    case "biannual":
      interval = "month";
      intervalCount = 6;
      defaultDescription = "Biannual membership dues (every 6 months)";
      break;
    case "annual":
      interval = "year";
      intervalCount = 1;
      defaultDescription = "Annual membership dues";
      break;
  }

  // Build line items: recurring dues + optional one-time enrollment fee.
  // Checkout sessions support mixing one-time and recurring prices in subscription mode.
  // The one-time item is charged on the first invoice only.
  const lineItems: Array<{
    price_data: {
      currency: string;
      product_data: { name: string; description?: string };
      unit_amount: number;
      recurring?: { interval: "month" | "year"; interval_count: number };
    };
    quantity: number;
  }> = [
    {
      price_data: {
        currency: "usd",
        product_data: {
          name: lineItemName ?? `${planName} Dues`,
          description: lineItemDescription ?? defaultDescription,
        },
        unit_amount: priceAmountCents,
        recurring: {
          interval: interval,
          interval_count: intervalCount,
        },
      },
      quantity: 1,
    },
  ];

  if (enrollmentFee) {
    lineItems.push({
      price_data: {
        currency: "usd",
        product_data: {
          name: enrollmentFee.description || `${planName} Enrollment Fee`,
        },
        unit_amount: enrollmentFee.amountCents,
      },
      quantity: 1,
    });
  }

  // Create checkout session with subscription mode
  const session = await stripe.checkout.sessions.create({
    customer: customerId,
    mode: "subscription",
    line_items: lineItems,
    subscription_data: {
      metadata: {
        membership_id: membershipId,
        member_id: memberId,
        organization_id: organizationId,
        billing_frequency: billingFrequency,
        // Track if enrollment fee is included
        ...(enrollmentFee && {
          includes_enrollment_fee: "true",
          enrollment_fee_amount_cents: String(enrollmentFee.amountCents),
        }),
      },
      // Note: billing_cycle_anchor_config is not supported in checkout sessions.
      // The billing day defaults to the checkout completion date, which matches
      // the member's billingAnniversaryDay (set to today during member creation).
      // Stripe Connect: Destination charges for subscriptions
      // Each invoice payment will be split automatically
      ...(connectParams && {
        transfer_data: {
          destination: connectParams.stripeConnectId,
        },
        // Set application_fee_percent as belt-and-suspenders protection so the
        // first invoice has the correct fee even if invoice.created webhook
        // can't find the membership yet (race condition).
        ...(connectParams.applicationFeeCents > 0 && priceAmountCents > 0 && {
          application_fee_percent:
            Math.ceil((connectParams.applicationFeeCents / priceAmountCents) * 10000) / 100,
        }),
      }),
    },
    metadata: {
      membership_id: membershipId,
      member_id: memberId,
      organization_id: organizationId,
      billing_frequency: billingFrequency,
      // Also track in session metadata for checkout.session.completed
      ...(enrollmentFee && {
        includes_enrollment_fee: "true",
        enrollment_fee_amount_cents: String(enrollmentFee.amountCents),
      }),
    },
    success_url: successUrl,
    cancel_url: cancelUrl,
  });

  if (!session.url) {
    throw new Error("Failed to create checkout session URL");
  }

  return { url: session.url, sessionId: session.id };
}

/**
 * Connect account parameters for destination charges
 */
export interface ConnectParams {
  /** The connected account ID (e.g., acct_xxxxx) */
  stripeConnectId: string;
  /** Platform fee in cents to keep (Amanah Logic's cut) */
  applicationFeeCents: number;
}

/**
 * Fee calculation result
 */
export interface FeeCalculation {
  /** What the member pays (total charge amount) */
  chargeAmountCents: number;
  /** Base amount before fees (what the org "receives" conceptually) */
  baseAmountCents: number;
  /** Stripe's processing fee */
  stripeFeeCents: number;
  /** Platform fee (Amanah Logic's cut) */
  platformFeeCents: number;
  /** For Connect: application_fee_amount (platform fee + stripe fee) */
  applicationFeeCents: number;
  /** What the org actually receives after all fees */
  netAmountCents: number;
  /** Fee breakdown for display purposes */
  breakdown: {
    baseAmount: number;
    stripeFee: number;
    platformFee: number;
    totalFees: number;
    chargeAmount: number;
  };
}

/**
 * Resolve the platform fee for a specific billing frequency.
 * Returns the dollar amount for the given frequency from the org's platform fees.
 */
export function getPlatformFee(
  platformFees: PlatformFees | null | undefined,
  frequency: BillingFrequency
): number {
  if (!platformFees) return 0;
  return platformFees[frequency] || 0;
}

/**
 * Whether the one-time enrollment fee is grossed up for Stripe processing.
 *
 * The platform fee never applies to enrollment. Stripe's fee is passed to the
 * member only when the org passes fees in general AND hasn't opted enrollment
 * out (pass_fees_on_enrollment). When opted out, the member pays the flat
 * enrollment fee and the org absorbs Stripe's cut.
 */
export function enrollmentPassesFees(org: {
  passFeesToMember?: boolean | null;
  passFeesOnEnrollment?: boolean | null;
}): boolean {
  return Boolean(org.passFeesToMember) && org.passFeesOnEnrollment !== false;
}

/**
 * Read the enrollment gross-up flag frozen into SetupIntent / PaymentIntent
 * metadata. Intents created before the enrollment_pass_fees key existed follow
 * the org's CURRENT setting when an org is supplied (so flipping the setting
 * also covers links already sent), otherwise pass_fees_to_member.
 */
export function enrollmentPassesFeesFromMetadata(
  metadata: Record<string, string | undefined> | null | undefined,
  org?: { passFeesToMember?: boolean | null; passFeesOnEnrollment?: boolean | null } | null
): boolean {
  const frozen = metadata?.enrollment_pass_fees;
  if (frozen !== undefined) return frozen === "true";
  if (org) return enrollmentPassesFees(org);
  return metadata?.pass_fees_to_member === "true";
}

/**
 * Calculate fees for a payment
 *
 * @param baseAmountCents - The base amount (e.g., dues amount) in cents
 * @param platformFeeDollars - The platform fee in dollars (from org.platformFees)
 * @param passFeesToMember - If true, gross-up so org receives full base amount
 * @returns Fee calculation with all breakdowns
 */
export function calculateFees(
  baseAmountCents: number,
  platformFeeDollars: number,
  passFeesToMember: boolean = false
): FeeCalculation {
  const stripeFeePercent = 0.029; // 2.9%
  const stripeFixedFeeCents = 30; // $0.30 in cents
  const platformFeeCents = Math.round(platformFeeDollars * 100);

  let chargeAmountCents: number;
  let stripeFeeCents: number;
  let netAmountCents: number;

  if (passFeesToMember) {
    // GROSS-UP MODE: Calculate what to charge so org gets the full base amount
    // Formula: charge = (base + platformFee + stripeFixed) / (1 - stripePercent)
    // This ensures: charge - stripeFee - platformFee = base
    chargeAmountCents = Math.ceil(
      (baseAmountCents + platformFeeCents + stripeFixedFeeCents) / (1 - stripeFeePercent)
    );
    stripeFeeCents = Math.round(chargeAmountCents * stripeFeePercent) + stripeFixedFeeCents;
    // Org receives the base amount (that's the whole point)
    netAmountCents = baseAmountCents;
  } else {
    // STANDARD MODE: Org absorbs Stripe fees only; platform fee always passed to member
    chargeAmountCents = baseAmountCents + platformFeeCents;
    stripeFeeCents = Math.round(chargeAmountCents * stripeFeePercent) + stripeFixedFeeCents;
    // Org receives base minus Stripe fee (platform fee is paid by member, not deducted from org)
    netAmountCents = baseAmountCents - stripeFeeCents;
  }

  // For Connect destination charges, application_fee_amount includes both fees
  const applicationFeeCents = platformFeeCents + stripeFeeCents;

  // Human-readable breakdown in dollars
  const breakdown = {
    baseAmount: baseAmountCents / 100,
    stripeFee: stripeFeeCents / 100,
    platformFee: platformFeeCents / 100,
    totalFees: (stripeFeeCents + platformFeeCents) / 100,
    chargeAmount: chargeAmountCents / 100,
  };

  return {
    chargeAmountCents,
    baseAmountCents,
    stripeFeeCents,
    platformFeeCents,
    applicationFeeCents,
    netAmountCents,
    breakdown,
  };
}

/**
 * Fees for a one-off past-dues charge covering `months` whole months.
 *
 * Priced at the plan's MONTHLY rate regardless of the membership's billing
 * frequency: arrears are counted in months, and the per-month platform fee
 * applies to each. Stripe's fixed 30¢ is only paid once because it is a single
 * transaction, so this is slightly cheaper for the member than paying the
 * months one at a time.
 */
export function calculateArrearsCharge(params: {
  months: number;
  monthlyDuesCents: number;
  platformFeeMonthlyDollars: number;
  passFeesToMember: boolean;
}): FeeCalculation & { months: number } {
  const months = Math.max(0, Math.floor(params.months));
  const fees = calculateFees(
    months * params.monthlyDuesCents,
    months * params.platformFeeMonthlyDollars,
    params.passFeesToMember
  );
  return { ...fees, months };
}

/**
 * Reverse calculate base amount from a charge amount
 * Used by webhook to determine original dues amount from the charged amount
 *
 * @param chargeAmountCents - The total amount charged (includes fees)
 * @param platformFeeDollars - The platform fee in dollars
 * @param passFeesToMember - Whether Stripe fees were passed to the member
 * @returns The base amount in cents (what the org's dues are)
 */
export function reverseCalculateBaseAmount(
  chargeAmountCents: number,
  platformFeeDollars: number,
  passFeesToMember: boolean = true
): number {
  const platformFeeCents = Math.round(platformFeeDollars * 100);

  if (passFeesToMember) {
    // Reverse the gross-up formula:
    // charge = (base + platformFee + stripeFixed) / (1 - stripePercent)
    // base = charge * (1 - stripePercent) - platformFee - stripeFixed
    const stripeFeePercent = 0.029;
    const stripeFixedFeeCents = 30;
    const baseAmountCents = Math.floor(
      chargeAmountCents * (1 - stripeFeePercent) - platformFeeCents - stripeFixedFeeCents
    );
    return Math.max(0, baseAmountCents);
  } else {
    // Standard mode: charge = base + platformFee, so base = charge - platformFee
    return Math.max(0, chargeAmountCents - platformFeeCents);
  }
}

/**
 * Create a PaymentIntent for a one-time charge
 *
 * If connectParams is provided, creates a destination charge that:
 * - Charges the customer on the platform account
 * - Automatically transfers funds to the connected account
 * - Keeps the application fee on the platform account
 */
export async function createPaymentIntent(params: {
  customerId: string;
  amountCents: number;
  membershipId: string;
  memberId: string;
  organizationId: string;
  paymentId?: string;
  description?: string;
  /** Optional Connect params for destination charges */
  connectParams?: ConnectParams;
}): Promise<{ clientSecret: string; paymentIntentId: string }> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const {
    customerId,
    amountCents,
    membershipId,
    memberId,
    organizationId,
    paymentId,
    description,
    connectParams,
  } = params;

  const paymentIntent = await stripe.paymentIntents.create({
    amount: amountCents,
    currency: "usd",
    customer: customerId,
    description: description || "Membership payment",
    metadata: {
      membership_id: membershipId,
      member_id: memberId,
      organization_id: organizationId,
      ...(paymentId && { payment_id: paymentId }),
    },
    automatic_payment_methods: {
      enabled: true,
      allow_redirects: "never",
    },
    // Stripe Connect: Destination charge with application fee
    ...(connectParams && {
      application_fee_amount: connectParams.applicationFeeCents,
      transfer_data: {
        destination: connectParams.stripeConnectId,
      },
    }),
  });

  if (!paymentIntent.client_secret) {
    throw new Error("Failed to create payment intent");
  }

  return {
    clientSecret: paymentIntent.client_secret,
    paymentIntentId: paymentIntent.id,
  };
}

/**
 * Confirm a PaymentIntent with the customer's default payment method
 */
export async function confirmPaymentIntent(params: {
  paymentIntentId: string;
  paymentMethodId?: string;
}): Promise<{ status: string; succeeded: boolean }> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const { paymentIntentId, paymentMethodId } = params;

  // Get the payment intent first to check its current state
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId);

  if (intent.status === "succeeded") {
    return { status: "succeeded", succeeded: true };
  }

  // Confirm with payment method if provided, otherwise use default
  const confirmed = await stripe.paymentIntents.confirm(paymentIntentId, {
    ...(paymentMethodId && { payment_method: paymentMethodId }),
  });

  return {
    status: confirmed.status,
    succeeded: confirmed.status === "succeeded",
  };
}

/**
 * Update a Stripe subscription's pricing when plan or billing frequency changes.
 *
 * Creates a new price object with the correct amount/interval and swaps it on
 * the existing subscription. Proration is disabled so the new price takes effect
 * at the next billing cycle.
 */
export async function updateSubscriptionPricing(params: {
  subscriptionId: string;
  newDuesAmountCents: number;
  newBillingFrequency: StripeBillingFrequency;
  passFeesToMember: boolean;
  platformFeeDollars: number;
  planName: string;
  stripeConnectAccountId?: string;
}): Promise<{ subscription: Stripe.Subscription; newChargeAmountCents: number }> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const {
    subscriptionId,
    newDuesAmountCents,
    newBillingFrequency,
    passFeesToMember,
    platformFeeDollars,
    planName,
    stripeConnectAccountId,
  } = params;

  const fees = calculateFees(newDuesAmountCents, platformFeeDollars, passFeesToMember);

  let interval: "month" | "year" = "month";
  let intervalCount = 1;
  switch (newBillingFrequency) {
    case "monthly":
      interval = "month";
      intervalCount = 1;
      break;
    case "biannual":
      interval = "month";
      intervalCount = 6;
      break;
    case "annual":
      interval = "year";
      intervalCount = 1;
      break;
  }

  // Create new price
  const newPrice = await stripe.prices.create({
    currency: "usd",
    unit_amount: fees.chargeAmountCents,
    recurring: { interval, interval_count: intervalCount },
    product_data: { name: `${planName} Dues` },
  });

  // Get current subscription to find the existing item
  const currentSub = await stripe.subscriptions.retrieve(subscriptionId);
  const existingItem = currentSub.items.data[0];

  if (!existingItem) {
    throw new Error("Subscription has no items");
  }

  // Update params: swap the price, update metadata
  const updateParams: Stripe.SubscriptionUpdateParams = {
    items: [
      { id: existingItem.id, price: newPrice.id },
    ],
    proration_behavior: "none",
    metadata: {
      ...((currentSub.metadata || {}) as Record<string, string>),
      billing_frequency: newBillingFrequency,
    },
  };

  // When the billing interval itself changes, Stripe does NOT start the new
  // interval at the end of the period the member already paid for:
  // - same unit (1 month -> 6 months): it keeps the original anchor and stretches
  //   the current period, so months in between are never billed
  // - different unit (month -> year): it re-anchors to now and charges immediately,
  //   overlapping the period already paid
  // Pin the switch to the paid-through date with a trial instead: nothing is
  // charged until then, and the first full new-interval invoice lands on that date.
  const oldRecurring = existingItem.price.recurring;
  const intervalChanged =
    oldRecurring?.interval !== interval || (oldRecurring?.interval_count ?? 1) !== intervalCount;
  if (intervalChanged) {
    const paidThrough =
      (existingItem as unknown as { current_period_end?: number }).current_period_end ??
      (currentSub as unknown as { current_period_end?: number }).current_period_end;
    const nowSec = Math.floor(Date.now() / 1000);
    // Already past paid-through: end the trial in a couple of minutes so the new
    // interval bills right away. (billing_cycle_anchor: "now" is NOT an option —
    // with proration off it moves the anchor without ever issuing an invoice.)
    updateParams.trial_end =
      paidThrough && paidThrough > nowSec + 120 ? paidThrough : nowSec + 120;
  }

  // Update application_fee_percent for Connect
  if (stripeConnectAccountId && fees.chargeAmountCents > 0) {
    updateParams.application_fee_percent =
      Math.ceil((fees.applicationFeeCents / fees.chargeAmountCents) * 10000) / 100;
  }

  const subscription = await stripe.subscriptions.update(subscriptionId, updateParams);

  return { subscription, newChargeAmountCents: fees.chargeAmountCents };
}

/**
 * Move a live subscription's next charge to `chargeAt` (Unix seconds).
 *
 * Done with a trial: nothing is charged or credited now, the next invoice is
 * issued at `chargeAt`, and the subscription renews on that day from then on.
 * The caller makes sure the date is far enough ahead.
 */
export async function setSubscriptionNextChargeDate(
  subscriptionId: string,
  chargeAt: number
): Promise<void> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  await stripe.subscriptions.update(subscriptionId, {
    trial_end: chargeAt,
    proration_behavior: "none",
  });
}

/**
 * Pause a Stripe subscription
 */
export async function pauseSubscription(subscriptionId: string): Promise<void> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  await stripe.subscriptions.update(subscriptionId, {
    pause_collection: {
      behavior: "mark_uncollectible",
    },
  });
}

/**
 * Resume a paused Stripe subscription
 */
export async function resumeSubscription(subscriptionId: string): Promise<void> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  await stripe.subscriptions.update(subscriptionId, {
    pause_collection: null,
  });
}

/**
 * Cancel a Stripe subscription
 */
export async function cancelSubscription(subscriptionId: string): Promise<boolean> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);

    if (subscription.status === "canceled") {
      return true; // Already canceled
    }

    await stripe.subscriptions.cancel(subscriptionId);
    return true;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // If subscription doesn't exist, treat as success
    if (errorMessage.includes("No such subscription")) {
      return true;
    }

    throw error;
  }
}

/** Statuses in which a subscription can still bill (or start billing) the customer. */
const BILLABLE_SUBSCRIPTION_STATUSES: Stripe.Subscription.Status[] = [
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "incomplete",
  "paused",
];

/**
 * Retire every subscription that can still bill for a membership, so a
 * replacement can be created without the member ending up with two.
 *
 * Call this BEFORE creating the replacement and before changing the
 * customer's default card: a default-card change triggers past-due recovery,
 * which would pay the old subscription's open invoice on top of whatever was
 * just collected.
 *
 * Looks in two places, because the membership row is not always right about
 * where its subscription lives: the subscription the row points at, and every
 * subscription tagged with this membership on the given customers (the
 * member's own, and a payer's).
 *
 * For each one found: untag it (the webhook matches cancellations to a
 * membership by metadata.membership_id and would otherwise unlink the
 * replacement), cancel it, and void the invoices it left open.
 *
 * Throws if a cancellation fails. The caller must not go on to create a
 * second subscription in that case.
 */
export async function retireMembershipSubscriptions(params: {
  membershipId: string;
  /** The subscription the membership row points at, if any. */
  linkedSubscriptionId?: string | null;
  /** Customers that may hold a subscription for this membership. */
  customerIds: Array<string | null | undefined>;
  /** Short note left on the retired subscription for whoever audits it later. */
  reason: string;
}): Promise<string[]> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const { membershipId, linkedSubscriptionId, reason } = params;
  const candidates = new Map<string, Stripe.Subscription>();

  if (linkedSubscriptionId) {
    try {
      const linked = await stripe.subscriptions.retrieve(linkedSubscriptionId);
      // A linked subscription tagged for a different membership is not ours to cancel.
      const taggedFor = linked.metadata?.membership_id;
      if (!taggedFor || taggedFor === membershipId) {
        candidates.set(linked.id, linked);
      }
    } catch (err) {
      if (!isStripeResourceMissingError(err)) throw err;
    }
  }

  const customerIds = [...new Set(params.customerIds.filter((id): id is string => !!id))];
  for (const customerId of customerIds) {
    try {
      const subscriptions = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
      });
      for (const sub of subscriptions.data) {
        if (sub.metadata?.membership_id === membershipId) {
          candidates.set(sub.id, sub);
        }
      }
    } catch (err) {
      if (!isStripeResourceMissingError(err)) throw err;
    }
  }

  const retired: string[] = [];
  for (const sub of candidates.values()) {
    if (!BILLABLE_SUBSCRIPTION_STATUSES.includes(sub.status)) continue;

    try {
      await stripe.subscriptions.update(sub.id, {
        metadata: {
          membership_id: "",
          replaced_membership_id: membershipId,
          replaced_reason: reason.slice(0, 450),
        },
      });
    } catch (err) {
      // Stripe refuses some updates on half-created subscriptions. The webhook
      // also ignores a dying subscription the membership no longer points at,
      // so carry on to the cancel.
      console.error(`[Stripe] Could not untag subscription ${sub.id} before cancelling:`, err);
    }

    await stripe.subscriptions.cancel(sub.id);
    retired.push(sub.id);

    try {
      const openInvoices = await stripe.invoices.list({
        subscription: sub.id,
        status: "open",
        limit: 100,
      });
      for (const invoice of openInvoices.data) {
        await stripe.invoices.voidInvoice(invoice.id);
      }
    } catch (err) {
      // Stripe stops collecting on a cancelled subscription's invoices, and
      // recovery skips cancelled subscriptions, so a leftover open invoice
      // cannot charge anyone. Leave it for a human to tidy.
      console.error(`[Stripe] Could not void open invoices for retired subscription ${sub.id}:`, err);
    }
  }

  return retired;
}

/**
 * Get a customer's default payment method
 */
export async function getCustomerDefaultPaymentMethod(
  customerId: string
): Promise<{ id: string; type: string; last4: string; brand?: string; email?: string } | null> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const customer = await stripe.customers.retrieve(customerId);

  if (customer.deleted) {
    return null;
  }

  const defaultPaymentMethodId = customer.invoice_settings?.default_payment_method;

  if (!defaultPaymentMethodId || typeof defaultPaymentMethodId !== "string") {
    // Try to get from payment methods list
    const paymentMethods = await stripe.paymentMethods.list({
      customer: customerId,
      type: "card",
      limit: 1,
    });

    if (paymentMethods.data.length === 0) {
      return null;
    }

    return summarizeDefaultPaymentMethod(paymentMethods.data[0]);
  }

  const paymentMethod = await stripe.paymentMethods.retrieve(defaultPaymentMethodId);

  return summarizeDefaultPaymentMethod(paymentMethod);
}

function summarizeDefaultPaymentMethod(pm: Stripe.PaymentMethod) {
  if (pm.type === "link") {
    return { id: pm.id, type: pm.type, last4: "", brand: "link", email: pm.link?.email ?? undefined };
  }
  return {
    id: pm.id,
    type: pm.type,
    last4: pm.card?.last4 || "****",
    brand: pm.card?.brand,
  };
}

/**
 * Shape a Stripe PaymentMethod into what we store on memberships.payment_method.
 *
 * Link wallets have no card number to show; the old code sliced the Link
 * email's last 4 characters, which rendered as "LINK **** .com". Link is
 * stored as brand "link" with an empty last4 and the wallet email so the UI
 * can say "Link (name@example.com)".
 */
export function describePaymentMethod(pm: Stripe.PaymentMethod): PaymentMethodDetails {
  if (pm.type === "us_bank_account") {
    return {
      type: "us_bank_account",
      last4: pm.us_bank_account?.last4 || "****",
      bankName: pm.us_bank_account?.bank_name ?? undefined,
    };
  }
  if (pm.type === "link") {
    return {
      type: "card",
      brand: "link",
      last4: "",
      email: pm.link?.email ?? undefined,
    };
  }
  return {
    type: "card",
    last4: pm.card?.last4 || "****",
    brand: pm.card?.brand ?? undefined,
    expiryMonth: pm.card?.exp_month,
    expiryYear: pm.card?.exp_year,
  };
}

export interface PastDueRecoveryResult {
  subscriptionsChecked: number;
  /** Healthy subscriptions moved off the card that was replaced. */
  subscriptionsRepointed: string[];
  invoicesPaid: string[];
  invoicesFailed: Array<{ invoiceId: string; error: string }>;
}

/**
 * After a customer puts a new payment method on file (Customer Portal, an
 * admin-sent setup link, or a card tapped on the Terminal), bring every
 * subscription on that customer along.
 *
 * Two jobs:
 *
 * 1. Settle anything Stripe gave up on. With dunning set to "leave
 *    subscription past_due" instead of "cancel", exhausted invoices stay open
 *    and Stripe never touches them again. This points every past_due/unpaid
 *    subscription at the new payment method and pays its open invoices
 *    oldest-first. Each successful payment fires invoice.paid, which the
 *    webhook already turns into a payments row, so arrears for members with a
 *    live subscription are collected with no app-side math.
 *
 * 2. Move healthy subscriptions off the replaced card. A subscription carries
 *    its own default payment method, which wins over the customer default. A
 *    payer's customer holds one subscription per relative they pay for; if
 *    only the payer's own subscription follows the new card, the relatives'
 *    keep charging the dead one and go past_due at their next cycle. When the
 *    replaced card is known, every active/trialing subscription still pinned
 *    to it is repointed. Subscriptions on some other card are left alone.
 *
 * Declines are recorded, not thrown: a second bad card must not fail the
 * webhook that delivered the first good one.
 */
export async function recoverPastDueSubscriptions(params: {
  customerId: string;
  /** New default payment method. When omitted, the customer default is used. */
  paymentMethodId?: string | null;
  /** The card that was just replaced, when the caller knows it. */
  previousPaymentMethodId?: string | null;
}): Promise<PastDueRecoveryResult> {
  if (!stripe) {
    throw new Error("Stripe is not configured");
  }

  const result: PastDueRecoveryResult = {
    subscriptionsChecked: 0,
    subscriptionsRepointed: [],
    invoicesPaid: [],
    invoicesFailed: [],
  };

  let paymentMethodId = params.paymentMethodId ?? null;
  if (!paymentMethodId) {
    const customer = await stripe.customers.retrieve(params.customerId);
    if (!customer.deleted) {
      const def = customer.invoice_settings?.default_payment_method;
      paymentMethodId = typeof def === "string" ? def : def?.id ?? null;
    }
  }
  if (!paymentMethodId) return result;

  const replacedPaymentMethodId =
    params.previousPaymentMethodId && params.previousPaymentMethodId !== paymentMethodId
      ? params.previousPaymentMethodId
      : null;

  const subscriptions = await stripe.subscriptions.list({
    customer: params.customerId,
    status: "all",
    limit: 100,
  });

  for (const sub of subscriptions.data) {
    if (!sub.metadata?.membership_id) continue; // not one of ours

    const currentDefault =
      typeof sub.default_payment_method === "string"
        ? sub.default_payment_method
        : sub.default_payment_method?.id ?? null;

    if (sub.status === "active" || sub.status === "trialing") {
      if (replacedPaymentMethodId && currentDefault === replacedPaymentMethodId) {
        try {
          await stripe.subscriptions.update(sub.id, { default_payment_method: paymentMethodId });
          result.subscriptionsRepointed.push(sub.id);
        } catch (err) {
          // One stubborn subscription must not stop the rest from being recovered.
          console.error(`[Stripe] Failed to move subscription ${sub.id} to the new card:`, err);
        }
      }
      continue;
    }

    if (sub.status !== "past_due" && sub.status !== "unpaid") continue;
    result.subscriptionsChecked += 1;

    if (currentDefault !== paymentMethodId) {
      await stripe.subscriptions.update(sub.id, { default_payment_method: paymentMethodId });
    }

    const openInvoices = await stripe.invoices.list({
      subscription: sub.id,
      status: "open",
      limit: 24,
    });
    // Oldest first so paid_months/next_payment_due advance in order.
    const ordered = [...openInvoices.data].sort((a, b) => a.created - b.created);
    for (const invoice of ordered) {
      try {
        await stripe.invoices.pay(invoice.id, { payment_method: paymentMethodId });
        result.invoicesPaid.push(invoice.id);
      } catch (err) {
        result.invoicesFailed.push({
          invoiceId: invoice.id,
          error: err instanceof Error ? err.message : String(err),
        });
        // A decline here means the new card is bad too; stop hammering it.
        break;
      }
    }
  }

  return result;
}
