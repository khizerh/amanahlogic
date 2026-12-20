import "server-only";

import { createClientForContext } from "@/lib/supabase/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  Member,
  Membership,
  MembershipStatus,
  MembershipWithDetails,
  BillingFrequency,
  Payment,
  PaymentMethod,
  PaymentMethodDetails,
  PaymentStatus,
  PaymentType,
  Plan,
  PlanPricing,
  SubscriptionStatus,
  RevenueStats,
  FrequencyBreakdown,
  UpcomingCharge,
} from "@/lib/types";

// =============================================================================
// Input Types
// =============================================================================

export interface CreateMembershipInput {
  organizationId: string;
  memberId: string;
  planId: string;
  status?: MembershipStatus;
  billingFrequency?: BillingFrequency;
  billingAnniversaryDay?: number;
  paidMonths?: number;
  enrollmentFeeStatus?: "unpaid" | "paid" | "waived";
  joinDate?: string | null;
  nextPaymentDue?: string | null;
  eligibleDate?: string | null;
}

export interface UpdateMembershipInput extends Partial<CreateMembershipInput> {
  id: string;
  lastPaymentDate?: string | null;
  eligibleDate?: string | null;
  cancelledDate?: string | null;
  agreementSignedAt?: string | null;
  agreementId?: string | null;
  autoPayEnabled?: boolean;
  stripeSubscriptionId?: string | null;
  stripeCustomerId?: string | null;
  subscriptionStatus?: SubscriptionStatus | null;
  paymentMethod?: PaymentMethodDetails | null;
  payerMemberId?: string | null;
  payerRelationship?: Membership["payerRelationship"];
}

// =============================================================================
// MembershipsService
// =============================================================================

export class MembershipsService {
  /**
   * Get all memberships for an organization
   */
  static async getAll(organizationId: string): Promise<Membership[]> {
    const supabase = await createClientForContext();

    const { data, error } = await supabase
      .from("memberships")
      .select("*")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false });

    if (error) throw error;
    return transformMemberships(data || []);
  }

  /**
   * Get memberships with member and plan details
   */
  static async getAllWithDetails(
    organizationId: string,
    statusFilter?: MembershipStatus | "all"
  ): Promise<MembershipWithDetails[]> {
    const supabase = await createClientForContext();

    let query = supabase
      .from("memberships")
      .select(
        `
        *,
        member:members!memberships_member_id_fkey(*),
        plan:plans(*),
        recentPayments:payments(*)
      `
      )
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: false });

    if (statusFilter && statusFilter !== "all") {
      query = query.eq("status", statusFilter);
    }

    const { data, error } = await query;

    if (error) throw error;
    return transformMembershipsWithDetails(data || []);
  }

  /**
   * Get a single membership by ID
   */
  static async getById(membershipId: string, client?: SupabaseClient): Promise<Membership | null> {
    const supabase = client ?? (await createClientForContext());

    const { data, error } = await supabase
      .from("memberships")
      .select("*")
      .eq("id", membershipId)
      .single();

    if (error) {
      if (error.code === "PGRST116") return null;
      throw error;
    }

    return transformMembership(data);
  }

  /**
   * Get a membership with full details
   */
  static async getByIdWithDetails(
    membershipId: string
  ): Promise<MembershipWithDetails | null> {
    const supabase = await createClientForContext();

    const { data, error } = await supabase
      .from("memberships")
      .select(
        `
        *,
        member:members!memberships_member_id_fkey(*),
        plan:plans(*),
        recentPayments:payments(*)
      `
      )
      .eq("id", membershipId)
      .single();

    if (error) {
      if (error.code === "PGRST116") return null;
      throw error;
    }

    return transformMembershipWithDetails(data);
  }

  /**
   * Get membership by member ID
   */
  static async getByMemberId(memberId: string, client?: SupabaseClient): Promise<Membership | null> {
    const supabase = client ?? (await createClientForContext());

    const { data, error } = await supabase
      .from("memberships")
      .select("*")
      .eq("member_id", memberId)
      .single();

    if (error) {
      if (error.code === "PGRST116") return null;
      throw error;
    }

    return transformMembership(data);
  }

  /**
   * Get membership by Stripe subscription ID
   */
  static async getByStripeSubscriptionId(
    stripeSubscriptionId: string,
    supabase?: SupabaseClient
  ): Promise<Membership | null> {
    const client = supabase ?? (await createClientForContext());

    const { data, error } = await client
      .from("memberships")
      .select("*")
      .eq("stripe_subscription_id", stripeSubscriptionId)
      .single();

    if (error) {
      if (error.code === "PGRST116") return null;
      throw error;
    }

    return transformMembership(data);
  }

  /**
   * Get all memberships by Stripe customer ID.
   * Returns an array because one payer's customer ID may appear on multiple memberships.
   */
  static async getAllByStripeCustomerId(
    stripeCustomerId: string,
    supabase?: SupabaseClient
  ): Promise<Membership[]> {
    const client = supabase ?? (await createClientForContext());

    const { data, error } = await client
      .from("memberships")
      .select("*")
      .eq("stripe_customer_id", stripeCustomerId);

    if (error) throw error;
    return transformMemberships(data || []);
  }

  /**
   * Get memberships where this member is the payer (the "paying for" list)
   */
  static async getByPayerMemberId(
    payerMemberId: string,
    organizationId: string,
    supabase?: SupabaseClient
  ): Promise<Array<{
    membershipId: string;
    memberId: string;
    firstName: string;
    middleName: string | null;
    lastName: string;
    planName: string;
    status: string;
    billingFrequency: string;
    nextPaymentDue: string | null;
    paidMonths: number;
    autoPayEnabled: boolean;
    subscriptionStatus: string | null;
    payerRelationship: string | null;
    agreementSignedAt: string | null;
  }>> {
    const client = supabase ?? (await createClientForContext());

    const { data, error } = await client
      .from("memberships")
      .select(`
        id,
        status,
        billing_frequency,
        next_payment_due,
        paid_months,
        auto_pay_enabled,
        subscription_status,
        payer_relationship,
        agreement_signed_at,
        member:members!memberships_member_id_fkey(id, first_name, middle_name, last_name),
        plan:plans(name)
      `)
      .eq("payer_member_id", payerMemberId)
      .eq("organization_id", organizationId);

    if (error) throw error;
    return (data || []).map((row: Record<string, unknown>) => {
      const member = Array.isArray(row.member) ? row.member[0] : row.member;
      const plan = Array.isArray(row.plan) ? row.plan[0] : row.plan;
      return {
        membershipId: row.id as string,
        memberId: (member as Record<string, unknown>)?.id as string,
        firstName: (member as Record<string, unknown>)?.first_name as string,
        middleName: ((member as Record<string, unknown>)?.middle_name as string) || null,
        lastName: (member as Record<string, unknown>)?.last_name as string,
        planName: (plan as Record<string, unknown>)?.name as string || "Unknown Plan",
        status: row.status as string,
        billingFrequency: row.billing_frequency as string,
        nextPaymentDue: (row.next_payment_due as string) || null,
        paidMonths: row.paid_months as number,
        autoPayEnabled: row.auto_pay_enabled as boolean,
        subscriptionStatus: (row.subscription_status as string) || null,
        payerRelationship: (row.payer_relationship as string) || null,
        agreementSignedAt: (row.agreement_signed_at as string) || null,
      };
    });
  }

  /**
   * Create a new membership
   */
  static async create(
    input: CreateMembershipInput,
    supabase?: SupabaseClient
  ): Promise<Membership> {
    const client = supabase ?? (await createClientForContext());

    const { data, error } = await client
      .from("memberships")
      .insert({
        organization_id: input.organizationId,
        member_id: input.memberId,
        plan_id: input.planId,
        status: input.status || "pending",
        billing_frequency: input.billingFrequency || "monthly",
        billing_anniversary_day: input.billingAnniversaryDay,
        paid_months: input.paidMonths || 0,
        enrollment_fee_status: input.enrollmentFeeStatus || "unpaid",
        join_date: input.joinDate || null,
        next_payment_due: input.nextPaymentDue || null,
        eligible_date: input.eligibleDate || null,
      })
      .select()
      .single();

    if (error) throw error;
    return transformMembership(data);
  }

  /**
   * Update a membership
   */
  static async update(
    input: UpdateMembershipInput,
    supabase?: SupabaseClient
  ): Promise<Membership> {
    const client = supabase ?? (await createClientForContext());
    const { id, ...updates } = input;

    const dbUpdates: Record<string, unknown> = {};
    if (updates.organizationId !== undefined)
      dbUpdates.organization_id = updates.organizationId;
    if (updates.memberId !== undefined) dbUpdates.member_id = updates.memberId;
    if (updates.planId !== undefined) dbUpdates.plan_id = updates.planId;
    if (updates.status !== undefined) dbUpdates.status = updates.status;
    if (updates.billingFrequency !== undefined)
      dbUpdates.billing_frequency = updates.billingFrequency;
    if (updates.billingAnniversaryDay !== undefined)
      dbUpdates.billing_anniversary_day = updates.billingAnniversaryDay;
    if (updates.paidMonths !== undefined)
      dbUpdates.paid_months = updates.paidMonths;
    if (updates.enrollmentFeeStatus !== undefined)
      dbUpdates.enrollment_fee_status = updates.enrollmentFeeStatus;
    if (updates.joinDate !== undefined) dbUpdates.join_date = updates.joinDate;
    if (updates.lastPaymentDate !== undefined)
      dbUpdates.last_payment_date = updates.lastPaymentDate;
    if (updates.nextPaymentDue !== undefined)
      dbUpdates.next_payment_due = updates.nextPaymentDue;
    if (updates.eligibleDate !== undefined)
      dbUpdates.eligible_date = updates.eligibleDate;
    if (updates.cancelledDate !== undefined)
      dbUpdates.cancelled_date = updates.cancelledDate;
    if (updates.agreementSignedAt !== undefined)
      dbUpdates.agreement_signed_at = updates.agreementSignedAt;
    if (updates.agreementId !== undefined)
      dbUpdates.agreement_id = updates.agreementId;
    if (updates.autoPayEnabled !== undefined)
      dbUpdates.auto_pay_enabled = updates.autoPayEnabled;
    if (updates.stripeSubscriptionId !== undefined)
      dbUpdates.stripe_subscription_id = updates.stripeSubscriptionId;
    if (updates.stripeCustomerId !== undefined)
      dbUpdates.stripe_customer_id = updates.stripeCustomerId;
    if (updates.subscriptionStatus !== undefined)
      dbUpdates.subscription_status = updates.subscriptionStatus;
    if (updates.paymentMethod !== undefined)
      dbUpdates.payment_method = updates.paymentMethod;
    if (updates.payerMemberId !== undefined)
      dbUpdates.payer_member_id = updates.payerMemberId;
    if (updates.payerRelationship !== undefined)
      dbUpdates.payer_relationship = updates.payerRelationship;

    const { data, error } = await client
      .from("memberships")
      .update(dbUpdates)
      .eq("id", id)
      .select()
      .single();

    if (error) throw error;
    return transformMembership(data);
  }

  /**
   * Delete a membership
   */
  static async delete(membershipId: string): Promise<void> {
    const supabase = await createClientForContext();

    const { error } = await supabase
      .from("memberships")
      .delete()
      .eq("id", membershipId);

    if (error) throw error;
  }

  /**
   * Get memberships approaching eligibility
   * @param eligibilityMonths - Total months required for eligibility (default 60)
   * @param windowMonths - How many months before eligibility to include (default 5, so 55-59 for 60-month eligibility)
   */
  static async getApproachingEligibility(
    organizationId: string,
    options: {
      eligibilityMonths?: number;
      windowMonths?: number;
      limit?: number;
    } = {}
  ): Promise<MembershipWithDetails[]> {
    const { eligibilityMonths = 60, windowMonths = 5, limit = 10 } = options;
    const minMonths = eligibilityMonths - windowMonths;

    const supabase = await createClientForContext();

    const { data, error } = await supabase
      .from("memberships")
      .select(
        `
        *,
        member:members!memberships_member_id_fkey(*),
        plan:plans(*),
        recentPayments:payments(*)
      `
      )
      .eq("organization_id", organizationId)
      .gte("paid_months", minMonths)
      .lt("paid_months", eligibilityMonths)
      .order("paid_months", { ascending: false })
      .limit(limit);

    if (error) throw error;
    return transformMembershipsWithDetails(data || []);
  }

  /**
   * Get memberships with overdue payments
   */
  static async getOverdue(
    organizationId: string,
    gracePeriodDays: number = 7
  ): Promise<MembershipWithDetails[]> {
    const supabase = await createClientForContext();

    const thresholdDate = new Date();
    thresholdDate.setDate(thresholdDate.getDate() - gracePeriodDays);
    const threshold = thresholdDate.toISOString().split("T")[0];

    const { data, error } = await supabase
      .from("memberships")
      .select(
        `
        *,
        member:members!memberships_member_id_fkey(*),
        plan:plans(*),
        recentPayments:payments(*)
      `
      )
      .eq("organization_id", organizationId)
      .in("status", ["current", "lapsed"])
      .not("next_payment_due", "is", null)
      .lt("next_payment_due", threshold);

    if (error) throw error;
    return transformMembershipsWithDetails(data || []);
  }

  /**
   * Get memberships with recurring payments enabled
   */
  static async getWithAutoPay(
    organizationId: string
  ): Promise<MembershipWithDetails[]> {
    const supabase = await createClientForContext();

    const { data, error } = await supabase
      .from("memberships")
      .select(
        `
        *,
        member:members!memberships_member_id_fkey(*),
        plan:plans(*),
        recentPayments:payments(*)
      `
      )
      .eq("organization_id", organizationId)
      .eq("auto_pay_enabled", true);

    if (error) throw error;
    return transformMembershipsWithDetails(data || []);
  }

  /**
   * Get memberships without recurring payments (and no pending invite)
   */
  static async getWithoutAutoPay(
    organizationId: string
  ): Promise<MembershipWithDetails[]> {
    const supabase = await createClientForContext();

    const { data, error } = await supabase
      .from("memberships")
      .select(
        `
        *,
        member:members!memberships_member_id_fkey(*),
        plan:plans(*),
        recentPayments:payments(*)
      `
      )
      .eq("organization_id", organizationId)
      .eq("auto_pay_enabled", false)
      .eq("status", "current");

    if (error) throw error;
    return transformMembershipsWithDetails(data || []);
  }

  /**
   * Calculate revenue stats from active memberships joined with plan pricing.
   * Returns MRR, ARR, and breakdown by billing frequency.
   */
  static async getRevenueStats(organizationId: string): Promise<RevenueStats> {
    const supabase = await createClientForContext();

    const { data, error } = await supabase
      .from("memberships")
      .select("billing_frequency, plan:plans(pricing, name, type)")
      .eq("organization_id", organizationId)
      .eq("status", "current");

    if (error) throw error;

    const byFrequency: Record<BillingFrequency, { count: number; totalMonthly: number }> = {
      monthly: { count: 0, totalMonthly: 0 },
      biannual: { count: 0, totalMonthly: 0 },
      annual: { count: 0, totalMonthly: 0 },
    };

    for (const row of data || []) {
      const freq = row.billing_frequency as BillingFrequency;
      const plan = row.plan as unknown as { pricing: PlanPricing } | null;
      if (!plan?.pricing || !byFrequency[freq]) continue;

      const periodAmount = plan.pricing[freq] || 0;
      let monthlyEquiv = 0;
      switch (freq) {
        case "monthly": monthlyEquiv = periodAmount; break;
        case "biannual": monthlyEquiv = periodAmount / 6; break;
        case "annual": monthlyEquiv = periodAmount / 12; break;
      }

      byFrequency[freq].count++;
      byFrequency[freq].totalMonthly += monthlyEquiv;
    }

    const breakdown: FrequencyBreakdown[] = (["monthly", "biannual", "annual"] as BillingFrequency[]).map(freq => ({
      frequency: freq,
      memberCount: byFrequency[freq].count,
      monthlyEquivalent: Math.round(byFrequency[freq].totalMonthly * 100) / 100,
      annualEquivalent: Math.round(byFrequency[freq].totalMonthly * 12 * 100) / 100,
    }));

    const mrr = breakdown.reduce((sum, b) => sum + b.monthlyEquivalent, 0);

    return {
      mrr: Math.round(mrr * 100) / 100,
      arr: Math.round(mrr * 12 * 100) / 100,
      breakdown,
      totalSubscribed: breakdown.reduce((sum, b) => sum + b.memberCount, 0),
    };
  }

  /**
   * Get upcoming charges within the next N days.
   */
  static async getUpcomingCharges(
    organizationId: string,
    daysAhead: number = 30
  ): Promise<UpcomingCharge[]> {
    const supabase = await createClientForContext();

    const today = new Date();
    const futureDate = new Date(today);
    futureDate.setDate(futureDate.getDate() + daysAhead);
    const todayStr = today.toISOString().split("T")[0];
    const futureStr = futureDate.toISOString().split("T")[0];

    const { data, error } = await supabase
      .from("memberships")
      .select(`
        id,
        member_id,
        billing_frequency,
        next_payment_due,
        auto_pay_enabled,
        member:members!memberships_member_id_fkey(id, first_name, middle_name, last_name),
        plan:plans(name, type, pricing)
      `)
      .eq("organization_id", organizationId)
      .eq("status", "current")
      .gte("next_payment_due", todayStr)
      .lte("next_payment_due", futureStr)
      .order("next_payment_due", { ascending: true });

    if (error) throw error;

    return (data || []).map((row) => {
      const member = row.member as unknown as { id: string; first_name: string; middle_name: string | null; last_name: string } | null;
      const plan = row.plan as unknown as { name: string; type: string; pricing: PlanPricing } | null;
      const freq = row.billing_frequency as BillingFrequency;
      const amount = plan?.pricing?.[freq] || 0;

      return {
        membershipId: row.id,
        memberId: row.member_id,
        memberName: member
          ? `${member.first_name}${member.middle_name ? ` ${member.middle_name}` : ''} ${member.last_name}`
          : "Unknown",
        planName: plan?.name || "Unknown",
        planType: plan?.type || "unknown",
        amount,
        dueDate: row.next_payment_due,
        billingFrequency: freq,
        autoPayEnabled: row.auto_pay_enabled,
      };
    });
  }
}

// =============================================================================
// DB Row Interfaces (snake_case shapes returned by Supabase)
// =============================================================================

interface DbMembershipRow {
  id: string;
  organization_id: string;
  member_id: string;
  plan_id: string;
  status: MembershipStatus;
  billing_frequency: BillingFrequency;
  billing_anniversary_day: number;
  paid_months: number;
  enrollment_fee_status: "unpaid" | "paid" | "waived" | null;
  join_date: string | null;
  last_payment_date: string | null;
  next_payment_due: string | null;
  eligible_date: string | null;
  cancelled_date: string | null;
  agreement_signed_at: string | null;
  agreement_id: string | null;
  auto_pay_enabled: boolean;
  stripe_subscription_id: string | null;
  stripe_customer_id: string | null;
  subscription_status: SubscriptionStatus | null;
  payment_method: PaymentMethodDetails | null;
  payer_member_id: string | null;
  payer_relationship: Membership["payerRelationship"] | null;
  created_at: string;
  updated_at: string;
}

interface DbMemberJoinRow {
  id: string;
  organization_id: string;
  first_name: string;
  middle_name: string | null;
  last_name: string;
  email: string | null;
  phone: string | null;
  address: { street: string; city: string; state: string; zip: string };
  spouse_name: string | null;
  children: { id: string; name: string; dateOfBirth: string }[] | null;
  emergency_contact: { name: string; phone: string };
  preferred_language: "en" | "fa";
  user_id: string | null;
  sms_opted_in_at: string | null;
  sms_opted_out_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DbPlanJoinRow {
  id: string;
  organization_id: string;
  type: string;
  name: string;
  description: string;
  pricing: PlanPricing;
  enrollment_fee: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

interface DbPaymentJoinRow {
  id: string;
  organization_id: string;
  membership_id: string;
  member_id: string;
  type: PaymentType;
  method: PaymentMethod;
  status: PaymentStatus;
  amount: number;
  stripe_fee: number;
  platform_fee: number;
  total_charged: number;
  net_amount: number;
  months_credited: number;
  invoice_number: string | null;
  due_date: string | null;
  period_start: string | null;
  period_end: string | null;
  period_label: string | null;
  stripe_payment_intent_id: string | null;
  stripe_payment_method_type: string | null;
  check_number: string | null;
  zelle_transaction_id: string | null;
  notes: string | null;
  recorded_by: string | null;
  reminder_count: number;
  reminder_sent_at: string | null;
  reminders_paused: boolean;
  requires_review: boolean;
  created_at: string;
  paid_at: string | null;
  refunded_at: string | null;
}

interface DbMembershipWithDetailsRow extends DbMembershipRow {
  member: DbMemberJoinRow | DbMemberJoinRow[] | null;
  plan: DbPlanJoinRow | DbPlanJoinRow[] | null;
  recentPayments: DbPaymentJoinRow[] | null;
}

// =============================================================================
// Transform Functions
// =============================================================================

function transformMembership(dbMembership: DbMembershipRow): Membership {
  return {
    id: dbMembership.id,
    organizationId: dbMembership.organization_id,
    memberId: dbMembership.member_id,
    planId: dbMembership.plan_id,
    status: dbMembership.status,
    billingFrequency: dbMembership.billing_frequency,
    billingAnniversaryDay: dbMembership.billing_anniversary_day,
    paidMonths: dbMembership.paid_months,
    enrollmentFeeStatus: dbMembership.enrollment_fee_status || "unpaid",
    joinDate: dbMembership.join_date,
    lastPaymentDate: dbMembership.last_payment_date,
    nextPaymentDue: dbMembership.next_payment_due,
    eligibleDate: dbMembership.eligible_date,
    cancelledDate: dbMembership.cancelled_date,
    agreementSignedAt: dbMembership.agreement_signed_at,
    agreementId: dbMembership.agreement_id,
    autoPayEnabled: dbMembership.auto_pay_enabled,
    stripeSubscriptionId: dbMembership.stripe_subscription_id,
    stripeCustomerId: dbMembership.stripe_customer_id,
    subscriptionStatus: dbMembership.subscription_status,
    paymentMethod: dbMembership.payment_method,
    payerMemberId: dbMembership.payer_member_id,
    payerRelationship: dbMembership.payer_relationship ?? null,
    createdAt: dbMembership.created_at,
    updatedAt: dbMembership.updated_at,
  };
}

function transformMemberships(dbMemberships: DbMembershipRow[]): Membership[] {
  return dbMemberships.map(transformMembership);
}

function transformMembershipWithDetails(
  dbMembership: DbMembershipWithDetailsRow
): MembershipWithDetails {
  const member = Array.isArray(dbMembership.member)
    ? dbMembership.member[0]
    : dbMembership.member;
  const plan = Array.isArray(dbMembership.plan)
    ? dbMembership.plan[0]
    : dbMembership.plan;
  const payments = dbMembership.recentPayments || [];

  return {
    ...transformMembership(dbMembership),
    member: member
      ? {
          id: member.id,
          organizationId: member.organization_id,
          firstName: member.first_name,
          middleName: member.middle_name || null,
          lastName: member.last_name,
          email: member.email,
          phone: member.phone || "",
          address: member.address,
          spouseName: member.spouse_name,
          children: member.children || [],
          emergencyContact: member.emergency_contact,
          preferredLanguage: member.preferred_language,
          userId: member.user_id,
          smsOptedInAt: member.sms_opted_in_at ?? null,
          smsOptedOutAt: member.sms_opted_out_at ?? null,
          createdAt: member.created_at,
          updatedAt: member.updated_at,
        }
      : ({} as Member),
    plan: plan
      ? {
          id: plan.id,
          organizationId: plan.organization_id,
          type: plan.type,
          name: plan.name,
          description: plan.description,
          pricing: plan.pricing,
          enrollmentFee: plan.enrollment_fee,
          isActive: plan.is_active,
          createdAt: plan.created_at,
          updatedAt: plan.updated_at,
        }
      : ({} as Plan),
    recentPayments: payments.slice(0, 5).map((p: DbPaymentJoinRow): Payment => ({
      id: p.id,
      organizationId: p.organization_id,
      membershipId: p.membership_id,
      memberId: p.member_id,
      type: p.type,
      method: p.method,
      status: p.status,
      amount: p.amount,
      stripeFee: p.stripe_fee,
      platformFee: p.platform_fee,
      totalCharged: p.total_charged,
      netAmount: p.net_amount,
      monthsCredited: p.months_credited,
      invoiceNumber: p.invoice_number,
      dueDate: p.due_date,
      periodStart: p.period_start,
      periodEnd: p.period_end,
      periodLabel: p.period_label,
      stripePaymentIntentId: p.stripe_payment_intent_id,
      stripePaymentMethodType: p.stripe_payment_method_type ?? null,
      checkNumber: p.check_number,
      zelleTransactionId: p.zelle_transaction_id,
      notes: p.notes,
      recordedBy: p.recorded_by,
      reminderCount: p.reminder_count,
      reminderSentAt: p.reminder_sent_at,
      remindersPaused: p.reminders_paused,
      requiresReview: p.requires_review,
      createdAt: p.created_at,
      paidAt: p.paid_at,
      refundedAt: p.refunded_at,
      refundedAmount: Number((p as { refunded_amount?: number | string | null }).refunded_amount) || 0,
    })),
  };
}

function transformMembershipsWithDetails(
  dbMemberships: DbMembershipWithDetailsRow[]
): MembershipWithDetails[] {
  return dbMemberships.map(transformMembershipWithDetails);
}
