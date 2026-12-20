/**
 * Starts auto-pay for a sponsored membership on its payer's card.
 *
 * One code path for the three places this happens:
 *  - an admin assigns a payer who already has a card (POST /api/memberships/payer)
 *  - an admin starts it by hand for a member stuck "awaiting sponsor"
 *  - the sponsor saves a card through any of their setup links, and every
 *    membership still waiting on them starts (setup_intent.succeeded webhook)
 *
 * Three things keep a sponsor from being charged twice for one member:
 *  - a lock on the membership while its subscription is being created
 *    (autopay-claim.ts), so two requests landing together cannot both create one
 *  - a subscription already on the payer's customer for this membership is
 *    linked, never duplicated
 *  - if the site fails to save after Stripe has charged, the subscription is
 *    kept and the next attempt links it; it is only cancelled when no money
 *    has moved yet
 */

import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";

import { MembershipsService } from "@/lib/database/memberships";
import { MembersService } from "@/lib/database/members";
import { PlansService } from "@/lib/database/plans";
import { OrganizationsService } from "@/lib/database/organizations";
import { OnboardingInvitesService } from "@/lib/database/onboarding-invites";
import { createClientForContext } from "@/lib/supabase/server";
import { claimAutoPayStart, releaseAutoPayClaim } from "@/lib/billing/autopay-claim";
import { stripe, createMembershipSubscription, cancelSetupIntent } from "@/lib/stripe";
import {
  quoteSponsoredStart,
  sponsorStartBlocker,
  type SponsoredStartQuote,
} from "@/lib/billing/sponsored-autopay-plan";
import type { Member, Membership, Organization, PaymentMethodDetails, Plan } from "@/lib/types";

/** Subscription states that still bill (or will): never create a second one next to these. */
const LIVE_SUBSCRIPTION_STATUSES: ReadonlyArray<Stripe.Subscription.Status> = [
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "incomplete",
  "paused",
];

export type SponsoredAutoPayStage = "precondition" | "busy" | "stripe" | "ledger";

export class SponsoredAutoPayError extends Error {
  constructor(
    message: string,
    /**
     * Where it went wrong.
     *  precondition: this membership cannot be started this way; trying again changes nothing
     *  busy: another request is starting it right now
     *  stripe: Stripe refused or could not be reached; nothing was created
     *  ledger: the site could not save (the lock before Stripe, or the result after it)
     */
    public readonly stage: SponsoredAutoPayStage
  ) {
    super(message);
    this.name = "SponsoredAutoPayError";
  }
}

/**
 * Billing day (1-28) of a subscription whose first charge is deferred.
 *
 * The deferral is sent to Stripe as 00:00 UTC on the due date, so the day is
 * read off the date itself (or off the timestamp in UTC). Reading it in the
 * organization's timezone lands on the evening before: a member due Jan 1
 * would be stored as billing on the 28th.
 */
function deferredBillingDay(subscription: Stripe.Subscription, quote: SponsoredStartQuote): number {
  const fromLedger = quote.firstChargeOn ? parseInt(quote.firstChargeOn.slice(8, 10), 10) : NaN;
  if (Number.isFinite(fromLedger)) return Math.min(fromLedger, 28);
  // A linked subscription whose due date has since moved: use the day Stripe will charge.
  const day = subscription.trial_end
    ? new Date(subscription.trial_end * 1000).getUTCDate()
    : new Date(subscription.created * 1000).getUTCDate();
  return Math.min(day, 28);
}

/** Day of the month (1-28) of a moment in the organization's timezone. */
function billingDayOf(date: Date, timezone: string | null | undefined): number {
  const day = parseInt(
    date.toLocaleDateString("en-US", { day: "numeric", timeZone: timezone || "America/Los_Angeles" }),
    10
  );
  return Math.min(Number.isFinite(day) ? day : 1, 28);
}

function fullName(m: Pick<Member, "firstName" | "middleName" | "lastName">): string {
  return `${m.firstName} ${m.middleName ? `${m.middleName} ` : ""}${m.lastName}`.trim();
}

export interface SponsoredStartResult {
  membershipId: string;
  subscriptionId: string;
  subscriptionStatus: Stripe.Subscription.Status;
  /** True when a subscription for this membership already existed on the payer's customer and was linked instead of duplicated. */
  adopted: boolean;
  quote: SponsoredStartQuote;
}

/**
 * Create (or adopt) the subscription for one sponsored membership on the
 * payer's customer and record it on the membership.
 */
export async function startSponsoredAutoPay(params: {
  organizationId: string;
  membership: Membership;
  payerMemberId: string;
  /** Written to the membership. Leave undefined to keep the relationship already on the row. */
  payerRelationship?: Membership["payerRelationship"];
  payerCustomerId: string;
  paymentMethodId: string;
  /** Shown on the member page as the card in use. */
  paymentMethodDetails: PaymentMethodDetails | null;
  org: Organization;
  plan?: Plan | null;
  beneficiary?: Member | null;
  client?: SupabaseClient;
}): Promise<SponsoredStartResult> {
  const { organizationId, membership, payerMemberId, payerCustomerId, paymentMethodId, org, client } = params;

  if (!stripe) throw new SponsoredAutoPayError("Stripe is not configured", "precondition");
  if (membership.organizationId !== organizationId) {
    throw new SponsoredAutoPayError("Membership not found", "precondition");
  }
  if (membership.memberId === payerMemberId) {
    throw new SponsoredAutoPayError("A member cannot be their own payer", "precondition");
  }
  if (membership.stripeSubscriptionId) {
    throw new SponsoredAutoPayError("Member already has auto-pay enabled", "precondition");
  }

  const plan = params.plan ?? (await PlansService.getById(membership.planId, client));
  if (!plan) throw new SponsoredAutoPayError("Plan not found", "precondition");
  const beneficiary = params.beneficiary ?? (await MembersService.getById(membership.memberId, client));
  if (!beneficiary) throw new SponsoredAutoPayError("Beneficiary member not found", "precondition");

  const payerRelationship =
    params.payerRelationship !== undefined ? params.payerRelationship : membership.payerRelationship;

  const quote = quoteSponsoredStart({
    membership,
    payerMemberId,
    payerRelationship,
    plan,
    org,
    nowSeconds: Math.floor(Date.now() / 1000),
  });

  // One request at a time per membership from here on.
  const db = client ?? (await createClientForContext());
  let claimed: boolean;
  try {
    claimed = await claimAutoPayStart(membership.id, db);
  } catch (claimError) {
    console.error("[SponsoredAutoPay] Could not take the start lock on", membership.id, claimError);
    throw new SponsoredAutoPayError("Could not start auto-pay right now. Please try again.", "ledger");
  }
  if (!claimed) {
    throw new SponsoredAutoPayError(
      "Auto-pay is already being started for this member. Refresh in a minute before trying again.",
      "busy"
    );
  }

  try {
    // A subscription for this membership may already be on the payer's customer:
    // an earlier attempt that Stripe completed but the site failed to save.
    // Link it instead of charging the sponsor twice. Listed after the lock is
    // held, so nothing can appear between this check and the create below.
    const existing = (await stripe.subscriptions.list({ customer: payerCustomerId, status: "all", limit: 100 }))
      .data;
    const alreadyThere = existing.find(
      (s) => s.metadata?.membership_id === membership.id && LIVE_SUBSCRIPTION_STATUSES.includes(s.status)
    );

    let subscription: Stripe.Subscription;
    let adopted = false;
    if (alreadyThere) {
      subscription = alreadyThere;
      adopted = true;
    } else {
      try {
        const result = await createMembershipSubscription({
          customerId: payerCustomerId,
          paymentMethodId,
          membershipId: membership.id,
          memberId: membership.memberId,
          organizationId,
          planName: plan.name,
          duesAmountCents: quote.duesAmountCents,
          billingFrequency: quote.billingFrequency,
          passFeesToMember: org.passFeesToMember || false,
          platformFeeDollars: quote.platformFeeDollars,
          stripeConnectAccountId: org.stripeConnectId && org.stripeOnboarded ? org.stripeConnectId : undefined,
          stripeConnectOnboarded: org.stripeOnboarded,
          trialEnd: quote.trialEnd,
          payerMemberId,
          payerForMemberName: fullName(beneficiary),
        });
        subscription = result.subscription;
      } catch (error) {
        const detail = error instanceof Error ? error.message : "Failed to create subscription";
        throw new SponsoredAutoPayError(`Stripe subscription creation failed: ${detail}`, "stripe");
      }
    }

    // The day Stripe bills on is the day the ledger must count from: the
    // member's existing due date when the first charge was deferred to it,
    // otherwise the day the subscription began.
    const isTrialing = subscription.status === "trialing";
    const billingAnniversaryDay = isTrialing
      ? deferredBillingDay(subscription, quote)
      : billingDayOf(new Date(subscription.created * 1000), org.timezone);

    const ledgerUpdate = {
      id: membership.id,
      payerMemberId,
      ...(params.payerRelationship !== undefined && { payerRelationship: params.payerRelationship }),
      stripeCustomerId: payerCustomerId,
      stripeSubscriptionId: subscription.id,
      autoPayEnabled: true,
      subscriptionStatus: isTrialing ? ("trialing" as const) : ("active" as const),
      paymentMethod: params.paymentMethodDetails,
      billingAnniversaryDay,
    };

    let saved = false;
    let lastError: unknown;
    for (let attempt = 0; attempt < 2 && !saved; attempt++) {
      try {
        await MembershipsService.update(ledgerUpdate, client);
        saved = true;
      } catch (dbError) {
        lastError = dbError;
      }
    }

    if (!saved) {
      console.error("[SponsoredAutoPay] Ledger update failed after subscription", subscription.id, lastError);
      // Undo only what is clean to undo: a subscription this call created whose
      // first charge is still in the future. Once Stripe has charged (or tried
      // to), cancelling would keep the money and lose the subscription, and the
      // next attempt would charge again. Leave it; the next attempt links it.
      if (!adopted && isTrialing) {
        try {
          await stripe.subscriptions.cancel(subscription.id);
        } catch (cancelError) {
          console.error("[SponsoredAutoPay] Failed to cancel orphaned subscription:", cancelError);
        }
        throw new SponsoredAutoPayError("Failed to save payer assignment. Subscription was rolled back.", "ledger");
      }
      throw new SponsoredAutoPayError(
        "The subscription was created in Stripe but could not be saved here. Try again: it will be linked, not charged twice.",
        "ledger"
      );
    }

    return {
      membershipId: membership.id,
      subscriptionId: subscription.id,
      subscriptionStatus: subscription.status,
      adopted,
      quote,
    };
  } finally {
    // After a success the lock no longer matters; after a failure this lets a
    // retry go straight away instead of waiting it out.
    await releaseAutoPayClaim(membership.id, db);
  }
}

export interface AwaitingSponsored {
  membership: Membership;
  member: Member;
  plan: Plan;
}

/**
 * Memberships this member is the assigned payer for that have never had a
 * subscription and can be started on their card without anything else being
 * collected first.
 */
export async function listAwaitingSponsored(params: {
  organizationId: string;
  payerMemberId: string;
  /** A membership being handled separately (the one whose link is being used). */
  excludeMembershipId?: string;
  client: SupabaseClient;
}): Promise<AwaitingSponsored[]> {
  const { organizationId, payerMemberId, excludeMembershipId, client } = params;

  const { data, error } = await client
    .from("memberships")
    .select("id")
    .eq("organization_id", organizationId)
    .eq("payer_member_id", payerMemberId)
    .is("stripe_subscription_id", null)
    .neq("status", "cancelled");
  if (error) throw error;

  const result: AwaitingSponsored[] = [];
  for (const row of data || []) {
    const id = row.id as string;
    if (id === excludeMembershipId) continue;
    const membership = await MembershipsService.getById(id, client);
    if (!membership || sponsorStartBlocker(membership, payerMemberId) !== null) continue;
    // The payer's own membership can never be in here, but a bad row must not charge them twice.
    if (membership.memberId === payerMemberId) continue;
    const [member, plan] = await Promise.all([
      MembersService.getById(membership.memberId, client),
      PlansService.getById(membership.planId, client),
    ]);
    if (!member || !plan) continue;
    result.push({ membership, member, plan });
  }
  return result;
}

export interface AwaitingSponsoredQuote {
  membershipId: string;
  memberName: string;
  planName: string;
  quote: SponsoredStartQuote;
}

/** What saving a card will start for the people this member sponsors. Shown on the card-setup page. */
export async function quoteAwaitingSponsored(params: {
  organizationId: string;
  payerMemberId: string;
  excludeMembershipId?: string;
  org: Pick<Organization, "platformFees" | "platformFeeDiscounts" | "passFeesToMember">;
  client: SupabaseClient;
}): Promise<AwaitingSponsoredQuote[]> {
  const awaiting = await listAwaitingSponsored(params);
  const nowSeconds = Math.floor(Date.now() / 1000);
  return awaiting.map(({ membership, member, plan }) => ({
    membershipId: membership.id,
    memberName: fullName(member),
    planName: plan.name,
    quote: quoteSponsoredStart({
      membership,
      payerMemberId: params.payerMemberId,
      payerRelationship: membership.payerRelationship,
      plan,
      org: params.org,
      nowSeconds,
    }),
  }));
}

export interface SponsoredFanOutResult {
  started: SponsoredStartResult[];
  failed: Array<{ membershipId: string; error: string; stage: SponsoredAutoPayStage | "unknown" }>;
}

/**
 * The payer now has a card on `customerId`: start auto-pay for every
 * membership still waiting on them. Safe to run more than once for the same
 * card save: a membership that already started is no longer in the list, and
 * a subscription that exists in Stripe without a ledger row is linked.
 *
 * A declined card does not land in `failed`: Stripe still creates the
 * subscription (as incomplete), it is saved like any other, and the usual
 * failed-payment handling takes over.
 */
export async function startAwaitingSponsoredAutoPay(params: {
  organizationId: string;
  payerMemberId: string;
  customerId: string;
  paymentMethodId: string;
  paymentMethodDetails: PaymentMethodDetails | null;
  excludeMembershipId?: string;
  client: SupabaseClient;
}): Promise<SponsoredFanOutResult> {
  const { organizationId, payerMemberId, customerId, paymentMethodId, paymentMethodDetails, client } = params;
  const outcome: SponsoredFanOutResult = { started: [], failed: [] };
  if (!stripe) return outcome;

  const awaiting = await listAwaitingSponsored({
    organizationId,
    payerMemberId,
    excludeMembershipId: params.excludeMembershipId,
    client,
  });
  if (awaiting.length === 0) return outcome;

  // The card must be on the payer's own customer. A link whose customer belongs
  // to someone else (a sponsored member given their own link) starts nothing here.
  const customer = await stripe.customers.retrieve(customerId);
  if (customer.deleted) return outcome;
  const customerMemberId = customer.metadata?.member_id;
  if (customerMemberId && customerMemberId !== payerMemberId) {
    console.warn(
      `[SponsoredAutoPay] Customer ${customerId} belongs to member ${customerMemberId}, not payer ${payerMemberId}; nothing started`
    );
    return outcome;
  }

  const org = await OrganizationsService.getById(organizationId, client);
  if (!org) throw new Error(`Organization ${organizationId} not found`);

  for (const { membership, member, plan } of awaiting) {
    try {
      const result = await startSponsoredAutoPay({
        organizationId,
        membership,
        payerMemberId,
        payerCustomerId: customerId,
        paymentMethodId,
        paymentMethodDetails,
        org,
        plan,
        beneficiary: member,
        client,
      });
      outcome.started.push(result);
      console.log(
        `[SponsoredAutoPay] Membership ${membership.id} ${result.adopted ? "linked to" : "started on"} ${result.subscriptionId} (${result.subscriptionStatus})`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[SponsoredAutoPay] Could not start membership ${membership.id}:`, message);
      outcome.failed.push({
        membershipId: membership.id,
        error: message,
        stage: error instanceof SponsoredAutoPayError ? error.stage : "unknown",
      });
    }
  }

  await retireSetupLinks(customerId, outcome.started.map((s) => s.membershipId), client);

  return outcome;
}

/**
 * The per-member setup links the sponsor was emailed are now moot. Cancel them
 * so an old email cannot be used later (it would only hit "already on auto-pay",
 * but a dead link is clearer than a form that takes a card and does nothing).
 */
async function retireSetupLinks(customerId: string, membershipIds: string[], client: SupabaseClient): Promise<void> {
  if (!stripe || membershipIds.length === 0) return;
  try {
    const intents = await stripe.setupIntents.list({ customer: customerId, limit: 100 });
    for (const intent of intents.data) {
      const forMembership = intent.metadata?.membership_id;
      if (!forMembership || !membershipIds.includes(forMembership)) continue;
      if (intent.status === "succeeded" || intent.status === "canceled" || intent.status === "processing") continue;
      await cancelSetupIntent(intent.id);
      try {
        const invite = await OnboardingInvitesService.getBySetupIntentId(intent.id, client);
        if (invite && invite.status === "pending") {
          await OnboardingInvitesService.markCanceled(invite.id, client);
        }
      } catch (inviteError) {
        console.error("[SponsoredAutoPay] Could not close invite for setup link", intent.id, inviteError);
      }
    }
  } catch (error) {
    // Cosmetic cleanup: never undo a started subscription over it.
    console.error("[SponsoredAutoPay] Could not retire old setup links:", error);
  }
}
