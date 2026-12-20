/**
 * The member portal's side of sponsorship: what a sponsor sees on the
 * Sponsored tab, and what happens when they ask to add someone.
 *
 * Everything here runs for a logged-in member, not an admin, so it reads and
 * writes with the service-role client and filters by organization AND by the
 * member's own id on every query. Callers pass ids taken from the session
 * (the middleware's headers), never from the form.
 *
 * Submitting a request charges nothing and creates no member: it only adds a
 * row for the masjid to review in Pending.
 */

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

import { createServiceRoleClient } from "@/lib/supabase/server";
import { MembersService } from "@/lib/database/members";
import { OrganizationsService } from "@/lib/database/organizations";
import { ReturningApplicationsService } from "@/lib/database/returning-applications";
import { calculateFees, enrollmentPassesFees, isStripeConfigured } from "@/lib/stripe";
import { quoteSponsoredStart } from "@/lib/billing/sponsored-autopay-plan";
import { createAutopaySetupLink, SetupLinkError } from "@/lib/billing/setup-link";
import { getTodayInOrgTimezone } from "@/lib/billing/invoice-generator";
import { PAYER_RELATIONSHIPS, isPayerRelationship, type PayerRelationship } from "@/lib/billing/platform-fee";
import {
  checkSponsorRequest,
  isSamePerson,
  sponsorBlocker,
  MAX_PENDING_SPONSOR_REQUESTS,
  type SponsorRequestErrors,
  type SponsorRequestForm,
} from "@/lib/sponsorship/request-rules";
import type { BillingFrequency, Organization, PaymentMethodDetails, Plan } from "@/lib/types";

const FREQUENCIES: BillingFrequency[] = ["monthly", "biannual", "annual"];

const fullName = (m: { firstName: string; middleName?: string | null; lastName: string }) =>
  `${m.firstName} ${m.middleName ? `${m.middleName} ` : ""}${m.lastName}`;

function cardLabel(details: PaymentMethodDetails | null | undefined): string | null {
  const d = details as { brand?: string; last4?: string; type?: string } | null | undefined;
  if (!d?.last4) return null;
  const kind = d.brand || (d.type === "us_bank_account" ? "Bank account" : "Card");
  return `${kind.toUpperCase()} ending ${d.last4}`;
}

function dayBefore(ymd: string): string {
  const [y, m, d] = ymd.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - 86_400_000).toISOString().slice(0, 10);
}

interface SponsorSelf {
  member: NonNullable<Awaited<ReturnType<typeof MembersService.getById>>>;
  org: Organization;
  membership: {
    id: string;
    status: string;
    payerMemberId: string | null;
    billingFrequency: BillingFrequency;
    hasCard: boolean;
    cardLabel: string | null;
  } | null;
  /** Why this member cannot sponsor anyone, or null. */
  blocker: string | null;
}

async function loadSponsor(
  memberId: string,
  organizationId: string,
  client: SupabaseClient
): Promise<SponsorSelf | null> {
  const [member, org, membershipRes] = await Promise.all([
    MembersService.getById(memberId, client),
    OrganizationsService.getById(organizationId, client),
    client
      .from("memberships")
      .select("id, status, payer_member_id, billing_frequency, auto_pay_enabled, payment_method, stripe_customer_id")
      .eq("member_id", memberId)
      .eq("organization_id", organizationId)
      .maybeSingle(),
  ]);
  if (!member || member.organizationId !== organizationId || !org) return null;

  const row = membershipRes.data;
  const hasCard = !!(row && row.auto_pay_enabled && row.payment_method && row.stripe_customer_id);
  const membership = row
    ? {
        id: row.id as string,
        status: row.status as string,
        payerMemberId: (row.payer_member_id as string) || null,
        billingFrequency: ((row.billing_frequency as string) || "monthly") as BillingFrequency,
        hasCard,
        cardLabel: hasCard ? cardLabel(row.payment_method as PaymentMethodDetails) : null,
      }
    : null;

  return { member, org, membership, blocker: sponsorBlocker(membership) };
}

// =============================================================================
// Sponsored tab
// =============================================================================

export interface SponsoredMemberCard {
  membershipId: string;
  name: string;
  firstName: string;
  relationship: PayerRelationship | null;
  planName: string;
  billingFrequency: BillingFrequency;
  status: string;
  paidMonths: number;
  /** "YYYY-MM-DD", the day before the next dues date. Null when nothing has been paid yet. */
  paidThrough: string | null;
  /** "YYYY-MM-DD" of the next automatic charge. Null unless auto-pay is on. */
  nextChargeOn: string | null;
  /** Regular dues per billing period as charged to the sponsor, fees included. */
  chargeCents: number;
  autoPayOn: boolean;
  /** No subscription is running: the sponsor still has to set up payment for this member. */
  needsPayment: boolean;
  needsSignature: boolean;
  /** The member has no login of their own. */
  managedByYou: boolean;
}

export interface SponsorRequestCard {
  id: string;
  name: string;
  relationship: PayerRelationship | null;
  planName: string;
  status: "pending" | "rejected";
  submittedAt: string;
}

export interface SponsoredPageData {
  organizationName: string;
  timezone: string;
  /** Why this member cannot add anyone, or null. */
  blocker: string | null;
  members: SponsoredMemberCard[];
  requests: SponsorRequestCard[];
  /** Earliest upcoming automatic charge across sponsored members. */
  nextCharge: { on: string; cents: number; name: string } | null;
}

/** How long a "not approved" request stays on the list before it drops off. */
const REJECTED_VISIBLE_DAYS = 30;

export async function loadSponsoredPage(
  memberId: string,
  organizationId: string,
  client: SupabaseClient = createServiceRoleClient()
): Promise<SponsoredPageData | null> {
  const sponsor = await loadSponsor(memberId, organizationId, client);
  if (!sponsor) return null;
  const { org } = sponsor;

  const [{ data: rows, error }, applications] = await Promise.all([
    client
      .from("memberships")
      .select(
        `id, status, billing_frequency, next_payment_due, paid_months, auto_pay_enabled,
         stripe_subscription_id, payer_relationship, agreement_signed_at,
         member:members!memberships_member_id_fkey(id, first_name, middle_name, last_name, user_id),
         plan:plans(name, pricing)`
      )
      .eq("payer_member_id", memberId)
      .eq("organization_id", organizationId),
    ReturningApplicationsService.getBySponsor(organizationId, memberId, client),
  ]);
  if (error) throw error;

  const nowSeconds = Math.floor(Date.now() / 1000);
  const members: SponsoredMemberCard[] = (rows || [])
    .filter((row) => row.status !== "cancelled")
    .map((row) => {
      const m = (Array.isArray(row.member) ? row.member[0] : row.member) as Record<string, unknown> | null;
      const p = (Array.isArray(row.plan) ? row.plan[0] : row.plan) as Record<string, unknown> | null;
      const billingFrequency = ((row.billing_frequency as string) || "monthly") as BillingFrequency;
      const relationship = isPayerRelationship(row.payer_relationship) ? row.payer_relationship : null;
      const nextPaymentDue = row.next_payment_due ? String(row.next_payment_due).slice(0, 10) : null;
      const autoPayOn = !!(row.auto_pay_enabled && row.stripe_subscription_id);
      const quote = quoteSponsoredStart({
        membership: { billingFrequency, nextPaymentDue },
        payerMemberId: memberId,
        payerRelationship: relationship,
        plan: { pricing: (p?.pricing as Plan["pricing"]) ?? { monthly: 0, biannual: 0, annual: 0 } },
        org,
        nowSeconds,
      });
      const first = (m?.first_name as string) || "";
      return {
        membershipId: row.id as string,
        firstName: first,
        name: fullName({
          firstName: first,
          middleName: (m?.middle_name as string) || null,
          lastName: (m?.last_name as string) || "",
        }),
        relationship,
        planName: (p?.name as string) || "Membership",
        billingFrequency,
        status: row.status as string,
        paidMonths: (row.paid_months as number) || 0,
        paidThrough: nextPaymentDue ? dayBefore(nextPaymentDue) : null,
        nextChargeOn: autoPayOn ? nextPaymentDue : null,
        chargeCents: quote.chargeAmountCents,
        autoPayOn,
        needsPayment: !autoPayOn,
        needsSignature: !row.agreement_signed_at,
        managedByYou: !m?.user_id,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const cutoff = Date.now() - REJECTED_VISIBLE_DAYS * 86_400_000;
  const requests: SponsorRequestCard[] = applications
    .filter(
      (a) => a.status === "pending" || (a.status === "rejected" && new Date(a.updatedAt).getTime() > cutoff)
    )
    .map((a) => ({
      id: a.id,
      name: fullName(a),
      relationship: a.payerRelationship,
      planName: a.plan?.name || "Membership",
      status: a.status as "pending" | "rejected",
      submittedAt: a.createdAt,
    }));

  const today = getTodayInOrgTimezone(org.timezone || "America/Los_Angeles");
  const upcoming = members
    .filter((m) => m.nextChargeOn && m.nextChargeOn >= today)
    .sort((a, b) => a.nextChargeOn!.localeCompare(b.nextChargeOn!))[0];

  return {
    organizationName: org.name,
    timezone: org.timezone || "America/Los_Angeles",
    blocker: sponsor.blocker,
    members,
    requests,
    nextCharge: upcoming ? { on: upcoming.nextChargeOn!, cents: upcoming.chargeCents, name: upcoming.name } : null,
  };
}

// =============================================================================
// "Sponsor a member" form
// =============================================================================

export interface SponsorFormPlan {
  id: string;
  name: string;
  /** What the sponsor's card is charged per period, fees included: [frequency][relationship] in cents. Missing frequency = not offered. */
  charge: Partial<Record<BillingFrequency, Record<PayerRelationship, number>>>;
  /** One-time fee for a new member, fees included, in cents. 0 when the plan has none. */
  enrollmentFeeCents: number;
}

export interface SponsorFormData {
  organizationName: string;
  blocker: string | null;
  plans: SponsorFormPlan[];
  defaultFrequency: BillingFrequency;
  /** e.g. "VISA ending 4242", or null when the sponsor has no card on file. */
  cardLabel: string | null;
  /** Today in the organization's timezone; the latest allowed date of birth. */
  today: string;
  pendingCount: number;
}

async function loadActivePlans(organizationId: string, client: SupabaseClient): Promise<Plan[]> {
  const { data, error } = await client
    .from("plans")
    .select("id, organization_id, type, name, description, pricing, enrollment_fee, is_active")
    .eq("organization_id", organizationId)
    .eq("is_active", true)
    .order("type", { ascending: true });
  if (error) throw error;
  return (data || []).map(
    (p) =>
      ({
        id: p.id,
        organizationId: p.organization_id,
        type: p.type,
        name: p.name,
        description: p.description || "",
        pricing: p.pricing,
        enrollmentFee: Number(p.enrollment_fee) || 0,
        isActive: p.is_active,
      }) as Plan
  );
}

export async function loadSponsorForm(
  memberId: string,
  organizationId: string,
  client: SupabaseClient = createServiceRoleClient()
): Promise<SponsorFormData | null> {
  const sponsor = await loadSponsor(memberId, organizationId, client);
  if (!sponsor) return null;
  const { org } = sponsor;

  const [plans, applications] = await Promise.all([
    loadActivePlans(organizationId, client),
    ReturningApplicationsService.getBySponsor(organizationId, memberId, client),
  ]);

  const nowSeconds = Math.floor(Date.now() / 1000);
  const formPlans: SponsorFormPlan[] = plans.map((plan) => {
    const charge: SponsorFormPlan["charge"] = {};
    for (const frequency of FREQUENCIES) {
      if (!((plan.pricing?.[frequency] ?? 0) > 0)) continue;
      const byRelationship = {} as Record<PayerRelationship, number>;
      for (const relationship of PAYER_RELATIONSHIPS) {
        byRelationship[relationship] = quoteSponsoredStart({
          membership: { billingFrequency: frequency, nextPaymentDue: null },
          payerMemberId: memberId,
          payerRelationship: relationship,
          plan,
          org,
          nowSeconds,
        }).chargeAmountCents;
      }
      charge[frequency] = byRelationship;
    }
    const feeCents = Math.round((plan.enrollmentFee || 0) * 100);
    return {
      id: plan.id,
      name: plan.name,
      charge,
      enrollmentFeeCents:
        feeCents > 0 ? calculateFees(feeCents, 0, enrollmentPassesFees(org)).chargeAmountCents : 0,
    };
  });

  return {
    organizationName: org.name,
    blocker: sponsor.blocker,
    plans: formPlans.filter((p) => Object.keys(p.charge).length > 0),
    defaultFrequency: sponsor.membership?.billingFrequency ?? "annual",
    cardLabel: sponsor.membership?.cardLabel ?? null,
    today: getTodayInOrgTimezone(org.timezone || "America/Los_Angeles"),
    pendingCount: applications.filter((a) => a.status === "pending").length,
  };
}

export type SubmitSponsorRequestResult =
  | { ok: true; requestId: string; name: string }
  | { ok: false; error: string; fieldErrors?: SponsorRequestErrors };

/**
 * Save a member's request to sponsor someone. Nothing is charged and no member
 * is created; the masjid reviews it in Pending.
 */
export async function submitSponsorRequest(
  memberId: string,
  organizationId: string,
  form: SponsorRequestForm,
  client: SupabaseClient = createServiceRoleClient()
): Promise<SubmitSponsorRequestResult> {
  const sponsor = await loadSponsor(memberId, organizationId, client);
  if (!sponsor) return { ok: false, error: "Your membership could not be found. Please contact the masjid." };
  if (sponsor.blocker) return { ok: false, error: sponsor.blocker };
  const { org, member } = sponsor;

  const today = getTodayInOrgTimezone(org.timezone || "America/Los_Angeles");
  const checked = checkSponsorRequest(form, today);
  if (!checked.ok) {
    return { ok: false, error: "Please fix the highlighted fields.", fieldErrors: checked.errors };
  }
  const request = checked.value;

  // The plan must be one of this organization's active plans, with a price
  // for the chosen frequency. The id came from the browser.
  const plans = await loadActivePlans(organizationId, client);
  const plan = plans.find((p) => p.id === request.planId);
  if (!plan) {
    return { ok: false, error: "Please fix the highlighted fields.", fieldErrors: { planId: "Choose a plan." } };
  }
  if (!((plan.pricing?.[request.billingFrequency] ?? 0) > 0)) {
    return {
      ok: false,
      error: "Please fix the highlighted fields.",
      fieldErrors: { billingFrequency: "That plan cannot be paid on this schedule." },
    };
  }

  const [applications, sponsoredRes] = await Promise.all([
    ReturningApplicationsService.getBySponsor(organizationId, memberId, client),
    client
      .from("memberships")
      .select("status, member:members!memberships_member_id_fkey(first_name, last_name, date_of_birth)")
      .eq("payer_member_id", memberId)
      .eq("organization_id", organizationId),
  ]);
  if (sponsoredRes.error) throw sponsoredRes.error;

  const pending = applications.filter((a) => a.status === "pending");
  if (pending.length >= MAX_PENDING_SPONSOR_REQUESTS) {
    return {
      ok: false,
      error: `You already have ${pending.length} requests waiting for the masjid. Please wait for those to be reviewed first.`,
    };
  }
  if (pending.some((a) => isSamePerson(a, request))) {
    return {
      ok: false,
      error: `You already have a request for ${request.firstName} ${request.lastName} waiting for the masjid.`,
    };
  }
  const alreadySponsored = (sponsoredRes.data || []).some((row) => {
    if (row.status === "cancelled") return false;
    const m = (Array.isArray(row.member) ? row.member[0] : row.member) as Record<string, unknown> | null;
    if (!m) return false;
    return isSamePerson(
      {
        firstName: (m.first_name as string) || "",
        lastName: (m.last_name as string) || "",
        dateOfBirth: (m.date_of_birth as string) || null,
      },
      request
    );
  });
  if (alreadySponsored) {
    return { ok: false, error: `You already sponsor ${request.firstName} ${request.lastName}.` };
  }

  const created = await ReturningApplicationsService.create(
    {
      organizationId,
      kind: "sponsored",
      firstName: request.firstName,
      middleName: request.middleName,
      lastName: request.lastName,
      email: request.email,
      phone: request.phone,
      // Not asked on the form. The sponsor is the one the masjid will call.
      address: { street: "", city: "", state: "", zip: "" },
      emergencyContact: { name: fullName(member), phone: member.phone || "" },
      preferredLanguage: member.preferredLanguage || "en",
      planId: plan.id,
      billingFrequency: request.billingFrequency,
      paidMonths: 0,
      enrollmentFeeStatus: "unpaid",
      sponsorMemberId: memberId,
      payerRelationship: request.relationship,
      dateOfBirth: request.dateOfBirth,
      sponsorNote: request.note,
    },
    client
  );

  return { ok: true, requestId: created.id, name: `${request.firstName} ${request.lastName}` };
}

/**
 * A payment link for a member this sponsor pays for whose auto-pay is not
 * running. The link page shows the total (enrollment fee, past dues, first
 * dues) before anything is charged.
 */
export async function createSponsoredSetupUrl(
  memberId: string,
  organizationId: string,
  membershipId: string,
  client: SupabaseClient = createServiceRoleClient()
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  if (!isStripeConfigured()) return { ok: false, error: "Payment system is not configured" };

  const { data: membership } = await client
    .from("memberships")
    .select("id, member_id, status, payer_member_id, auto_pay_enabled, stripe_subscription_id")
    .eq("id", membershipId)
    .eq("organization_id", organizationId)
    .maybeSingle();

  // Same answer whether it does not exist or is not theirs.
  if (!membership || membership.payer_member_id !== memberId || membership.member_id === memberId) {
    return { ok: false, error: "Membership not found" };
  }
  if (membership.status === "cancelled") {
    return { ok: false, error: "This membership is cancelled. Please contact the masjid." };
  }
  if (membership.auto_pay_enabled && membership.stripe_subscription_id) {
    return { ok: false, error: "Auto-pay is already on for this member." };
  }

  try {
    const link = await createAutopaySetupLink({
      organizationId,
      membershipId: membership.id as string,
      memberId: membership.member_id as string,
      payerMemberId: memberId,
      client,
    });
    return { ok: true, url: link.url };
  } catch (error) {
    if (error instanceof SetupLinkError) return { ok: false, error: error.message };
    console.error("[Sponsored] could not create a payment link:", error);
    return { ok: false, error: "Failed to start payment setup" };
  }
}
