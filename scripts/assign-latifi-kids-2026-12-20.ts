/**
 * One-off: Mohammad Latifi was assigned as payer for his 3 kids before he had a
 * card (setup links never used). Creates the subscriptions on his customer the
 * same way POST /api/memberships/payer Path A does.
 *
 * Run from the repo root:
 *   NODE_ENV=development npx tsx --conditions=react-server --tsconfig tsconfig.json <this file> [--go]
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import * as fs from "fs";
import * as path from "path";

function loadEnvFile() {
  const envPath = path.resolve(process.cwd(), ".env.local");
  for (const line of fs.readFileSync(envPath, "utf-8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const [k, ...v] = t.split("=");
    const val = v.join("=").replace(/^["']|["']$/g, "");
    if (k && !process.env[k]) process.env[k] = val;
  }
}
loadEnvFile();

const GO = process.argv.includes("--go");
const ORG_ID = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
const PAYER_MEMBER_ID = "6e9e9c2b-f2b5-447f-adb0-aeb969f38bb2";
const PAYER_CUSTOMER = "cus_VK3U1X4dQzzVQU";
const KIDS = [
  { name: "Nadeem Latifi", membershipId: "b44a15c6-6df9-40d9-8750-65b2dd8db291" },
  { name: "Omaid Latifi", membershipId: "72674f52-44de-49bd-ac92-15e058d7c506" },
  { name: "Ariana Latifi", membershipId: "0ef0a29e-c57f-4f29-8a54-886c8d8e4c4a" },
];

async function main() {
  const { stripe, createMembershipSubscription, getCustomerDefaultPaymentMethod, calculateFees } = await import("@/lib/stripe");
  const { resolvePlatformFee } = await import("@/lib/billing/platform-fee");
  const { MembershipsService } = await import("@/lib/database/memberships");
  const { OrganizationsService } = await import("@/lib/database/organizations");
  const { PlansService } = await import("@/lib/database/plans");

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as SupabaseClient;

  const org = await OrganizationsService.getById(ORG_ID, supabase);
  if (!org || !stripe) throw new Error("org/stripe missing");
  const payerMembership = await MembershipsService.getById("c0bec4b1-1b4e-4951-b5ad-f5883dd2d31c", supabase);
  if (!payerMembership || payerMembership.stripeCustomerId !== PAYER_CUSTOMER) throw new Error("payer membership mismatch");
  const pm = await getCustomerDefaultPaymentMethod(PAYER_CUSTOMER);
  if (!pm) throw new Error("payer has no default payment method");
  console.log("payer pm", pm.id, pm.type);

  const existing = await stripe.subscriptions.list({ customer: PAYER_CUSTOMER, status: "all", limit: 100 });

  for (const kid of KIDS) {
    const m = await MembershipsService.getById(kid.membershipId, supabase);
    if (!m) throw new Error(`no membership ${kid.name}`);
    if (m.payerMemberId !== PAYER_MEMBER_ID) throw new Error(`${kid.name}: payer is not Mohammad`);
    if (m.stripeSubscriptionId) { console.log(`${kid.name}: already has ${m.stripeSubscriptionId}, skip`); continue; }
    if (existing.data.some((s) => s.metadata?.membership_id === m.id && s.status !== "canceled")) {
      console.log(`${kid.name}: live sub already on customer, skip`); continue;
    }
    const plan = await PlansService.getById(m.planId, supabase);
    if (!plan) throw new Error("no plan");
    const freq = (m.billingFrequency || "monthly") as "monthly" | "biannual" | "annual";
    const duesAmountCents = Math.round(plan.pricing[freq] * 100);
    const platformFeeDollars = resolvePlatformFee(
      { platformFees: org.platformFees, platformFeeDiscounts: org.platformFeeDiscounts, payerMemberId: PAYER_MEMBER_ID, payerRelationship: m.payerRelationship },
      freq
    );
    const fees = calculateFees(duesAmountCents, platformFeeDollars, org.passFeesToMember || false);
    let trialEnd: number | undefined;
    if (m.nextPaymentDue && new Date(m.nextPaymentDue) > new Date()) trialEnd = Math.floor(new Date(m.nextPaymentDue).getTime() / 1000);
    console.log(`${kid.name}: ${plan.name} ${freq} dues ${duesAmountCents} platformFee ${platformFeeDollars} (${m.payerRelationship}) charge ${fees.chargeAmountCents} trialEnd ${trialEnd ?? "none (charges now)"}`);
    if (!GO) continue;

    const { subscription } = await createMembershipSubscription({
      customerId: PAYER_CUSTOMER,
      paymentMethodId: pm.id,
      membershipId: m.id,
      memberId: m.memberId,
      organizationId: ORG_ID,
      planName: plan.name,
      duesAmountCents,
      billingFrequency: freq,
      passFeesToMember: org.passFeesToMember || false,
      platformFeeDollars,
      stripeConnectAccountId: org.stripeConnectId && org.stripeOnboarded ? org.stripeConnectId : undefined,
      stripeConnectOnboarded: org.stripeOnboarded,
      trialEnd,
      payerMemberId: PAYER_MEMBER_ID,
      payerForMemberName: kid.name,
    });
    try {
      await MembershipsService.update(
        {
          id: m.id,
          stripeCustomerId: PAYER_CUSTOMER,
          stripeSubscriptionId: subscription.id,
          autoPayEnabled: true,
          subscriptionStatus: subscription.status === "trialing" ? "trialing" : "active",
          paymentMethod: payerMembership.paymentMethod,
        },
        supabase
      );
    } catch (e) {
      console.error(`${kid.name}: DB update failed, cancelling ${subscription.id}`, e);
      await stripe.subscriptions.cancel(subscription.id);
      throw e;
    }
    console.log(`${kid.name}: created ${subscription.id} status ${subscription.status}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
