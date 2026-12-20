/**
 * One-off (Dec 2026): the 54 members whose hand-entered 2026 dues were moved to
 * a Jan 1, 2027 due date have no card on file. Mohib asked that each gets a
 * payment setup link. This does what POST /api/stripe/send-payment-setup does,
 * once per member: a link used before Jan 1 saves the card and charges on Jan 1.
 *
 * Skips (and lists) anyone with no email, a payer, a card already, or a due
 * date that is no longer 2027-01-01. Replaces an older unused link.
 *
 * Run WITHOUT --conditions=react-server (the email template cannot render under
 * it); scripts/stub-server-only.cjs stands in for the "server-only" guard:
 *
 * Dry run:  NODE_ENV=production npx tsx -r ./scripts/stub-server-only.cjs --tsconfig tsconfig.json scripts/send-jan1-setup-links.ts
 * Send:     ... scripts/send-jan1-setup-links.ts --go [--only <membershipId>]
 *
 * Re-run safe: a link created by an earlier run is reused, and a member whose
 * payment_setup email already went out since RUN_STARTED_FROM is skipped.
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
// .env.local points at localhost; these links go to real members.
const APP_URL = "https://www.amanahlogic.com";
process.env.NEXT_PUBLIC_APP_URL = APP_URL;
process.env.NEXT_PUBLIC_BASE_URL = APP_URL;

const GO = process.argv.includes("--go");
const ONLY = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const ORG_ID = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
const DUE = "2027-01-01";
/** Links and emails from this script on or after this moment count as already done. */
const RUN_STARTED_FROM = "2026-12-20T00:00:00Z";

const MEMBERSHIP_IDS = `
3d6e02b2-db31-42c6-98de-469ad6bd61c0 e60b4092-5556-44c9-80b5-aae4adf77410 56b06c01-0080-4292-8cb0-f1964cd41389
bd269101-bbe9-429e-b980-5bc41a398781 65517202-2544-478f-a6d3-31c1d521b17c df068266-da81-4ead-a85c-afcc165832b7
9b7b51fb-eb81-407c-b8d9-ebbdd18c315b ebf91895-e986-43ea-acfd-d26b28d0fc10 390a0491-021d-4a35-adf0-6e894993e241
6bc9c7cd-1d6b-4dff-a6e6-85a8c1176018 9cc48ee4-1ed3-4643-8bd9-e71bf5e7b34b 37d3f17f-fe7b-44ba-b52f-eaf551ebb114
91aac1a3-9889-4cf1-9efe-a8cda4065c62 f3aa5ac0-3598-4937-9f0c-4cb74fee71cb d4104e55-47f2-486c-a8a0-8d011a780b7f
09f75d47-8744-45a9-8077-74c648958d3d dc655b1f-f359-442b-b5d8-498ac4a97903 58dad9e5-4913-42cc-8cc5-8e1206e66020
bcde2e2f-58ec-490c-8b02-5efbc68d348d 47d3de84-8425-4766-9424-7eb682854be6 f8a1be3b-257c-4abd-b7dc-07a9fa4b415a
4615a88e-86a6-46d0-bd6b-3eaffadc739e 3bf6b348-5e0b-4bd2-8558-00f4cfb1d88e 7379ce03-38c2-4fd5-b389-3a55a05c78fa
4cc2c55c-ae99-4a40-b229-21ccfae2b541 737a21af-a926-4cab-a93b-c74d93cdb89c 1d620643-2cf1-428e-9891-67156ebb0ef8
b7d22ab5-507f-4dfc-accc-c6c9b4c20dd6 24306926-3522-4847-8b79-8feaa46a0bda 7c7f1e63-cff2-4ea8-83c7-c17480a09382
fbf9102e-7853-4b4f-a072-932c9376e7fe 97f66ecd-0ac7-48dd-b115-66062fdd0ac9 11be6a8b-e3aa-4572-bd40-5fbae0cbca35
c70a4ee3-420c-4251-9064-fd80f47417e9 199ce9df-825e-4c44-8b41-260375b8410d 2bda2b23-e364-49e3-9b30-6dc3b08e326d
b414aa98-5ba4-43d9-81d0-626df9b3ceaa c83efedd-edcc-4e0c-83bd-b69c272a5948 035f4aa9-d937-48c7-bf33-04199386185b
3b421921-7597-4315-be69-a60371e36424 5e99a823-54b2-4a08-9f51-c34d0856e867 f047aedd-cac5-45b5-b99f-fc7bb822854b
41ca5692-94ca-405a-821b-3594f1b076b2 2750a2e4-679a-4d70-aac4-ff24aaf5f2b5 c341fc4c-e4b2-4bd6-87c2-a05dc83859a3
d1239ab4-a6e9-4a33-9268-2b438ff7704e 32817a85-592f-4e82-8af8-c41db0a938c2 3d5d670f-8fa3-4cde-b853-c841cf708a4e
0c26f2f9-d201-4d62-8d25-2a5cec85f5c2 c41da254-2317-403a-a12e-114196cd704f 070fccb6-3527-43bb-ae12-d1316a43f650
99c97899-fd0a-4132-8da4-92108c0b95de 0bc71a81-7522-46a3-bd2f-dba8a272c2c9 fa840019-17f7-4800-b019-9e4f49dff923
`.trim().split(/\s+/);

async function main() {
  const { cancelSetupIntent, stripe } = await import("@/lib/stripe");
  const { createAutopaySetupLink } = await import("@/lib/billing/setup-link");
  const { sendPaymentSetupEmail } = await import("@/lib/email");
  const { MembershipsService } = await import("@/lib/database/memberships");
  const { MembersService } = await import("@/lib/database/members");
  const { PlansService } = await import("@/lib/database/plans");
  const { OnboardingInvitesService } = await import("@/lib/database/onboarding-invites");
  if (!stripe) throw new Error("Stripe is not configured");

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as SupabaseClient;

  if (MEMBERSHIP_IDS.length !== 54) throw new Error(`expected 54 ids, got ${MEMBERSHIP_IDS.length}`);

  const sent: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];

  for (const membershipId of MEMBERSHIP_IDS) {
    if (ONLY && membershipId !== ONLY) continue;

    const m = await MembershipsService.getById(membershipId, supabase);
    if (!m) { failed.push(`${membershipId}: membership not found`); continue; }
    const member = await MembersService.getById(m.memberId, supabase);
    if (!member) { failed.push(`${membershipId}: member not found`); continue; }
    const name = `${member.firstName} ${member.middleName ? `${member.middleName} ` : ""}${member.lastName}`.trim();

    if (m.nextPaymentDue !== DUE) { skipped.push(`${name}: due date is ${m.nextPaymentDue}, not ${DUE}`); continue; }
    if (m.autoPayEnabled || m.stripeSubscriptionId) { skipped.push(`${name}: already on auto-pay`); continue; }
    if (m.payerMemberId) { skipped.push(`${name}: has a payer (handle by hand)`); continue; }
    if (!member.email) { skipped.push(`${name}: no email`); continue; }

    const { data: alreadyEmailed, error: logError } = await supabase
      .from("email_logs")
      .select("id")
      .eq("member_id", member.id)
      .eq("template_type", "payment_setup")
      .in("status", ["sent", "delivered"])
      .gte("created_at", RUN_STARTED_FROM)
      .limit(1);
    if (logError) { failed.push(`${name}: could not read email log (${logError.message})`); continue; }
    if (alreadyEmailed && alreadyEmailed.length > 0) { skipped.push(`${name}: already emailed`); continue; }

    const pending = await OnboardingInvitesService.getPendingForMembership(membershipId, supabase);
    const reuse = !!(pending?.stripeSetupIntentId && pending.sentAt && pending.sentAt >= RUN_STARTED_FROM);

    if (!GO) {
      sent.push(
        `${name} <${member.email}> ${m.billingFrequency}` +
          (reuse ? " (link from earlier run)" : pending?.stripeSetupIntentId ? " (replaces an older link)" : "")
      );
      continue;
    }

    try {
      let url: string;
      let duesCharge: number;
      let planName: string;
      const billingFrequency = (m.billingFrequency || "monthly") as "monthly" | "biannual" | "annual";

      if (reuse) {
        const si = await stripe.setupIntents.retrieve(pending!.stripeSetupIntentId!);
        if (si.status !== "requires_payment_method" || !si.client_secret) {
          skipped.push(`${name}: earlier link is ${si.status}`);
          continue;
        }
        if (si.metadata?.membership_id !== membershipId || si.metadata?.next_payment_due !== DUE) {
          failed.push(`${name}: earlier link does not match this membership / due date`);
          continue;
        }
        url = `${APP_URL}/payment/setup?setup_intent=${si.id}&setup_intent_client_secret=${si.client_secret}`;
        duesCharge = Number(pending!.duesAmount ?? 0);
        const plan = await PlansService.getById(m.planId, supabase);
        if (!plan || !duesCharge) { failed.push(`${name}: could not price the earlier link`); continue; }
        planName = plan.name;
      } else {
        if (pending?.stripeSetupIntentId) {
          await cancelSetupIntent(pending.stripeSetupIntentId);
          await OnboardingInvitesService.markCanceled(pending.id, supabase);
        }
        const link = await createAutopaySetupLink({
          organizationId: ORG_ID,
          membershipId,
          memberId: member.id,
          client: supabase,
        });
        if (link.includesEnrollmentFee || link.arrears.arrearsMonths > 0 || link.nextPaymentDue !== DUE) {
          failed.push(`${name}: link has an enrollment fee, past dues or wrong date; not emailed (${link.setupIntentId})`);
          continue;
        }
        await OnboardingInvitesService.create(
          {
            organizationId: ORG_ID,
            membershipId,
            memberId: member.id,
            paymentMethod: "stripe",
            stripeSetupIntentId: link.setupIntentId,
            enrollmentFeeAmount: 0,
            includesEnrollmentFee: false,
            duesAmount: link.duesChargeCents / 100,
            billingFrequency: link.billingFrequency,
            plannedAmount: link.duesChargeCents / 100,
            sentAt: new Date().toISOString(),
          },
          supabase
        );
        url = link.url;
        duesCharge = link.duesChargeCents / 100;
        planName = link.plan.name;
      }
      if (!url.startsWith(APP_URL)) { failed.push(`${name}: link is not on ${APP_URL}`); continue; }

      const lang = member.preferredLanguage || "en";
      const firstChargeDate = new Date(DUE).toLocaleDateString(lang === "fa" ? "fa-IR" : "en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
        timeZone: "UTC",
      });

      const result = await sendPaymentSetupEmail({
        to: member.email,
        memberName: member.firstName,
        memberId: member.id,
        organizationId: ORG_ID,
        checkoutUrl: url,
        planName,
        duesAmount: duesCharge,
        billingFrequency,
        language: lang,
        firstChargeDate,
      });

      if (!result.success) {
        failed.push(`${name}: email failed (${result.error})`);
      } else {
        sent.push(`${name} <${member.email}> $${duesCharge.toFixed(2)} ${billingFrequency}, first charge ${firstChargeDate}`);
      }
    } catch (e) {
      failed.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  console.log(`\n${GO ? "SENT" : "WOULD SEND"} (${sent.length})`); sent.forEach((s) => console.log("  " + s));
  console.log(`\nSKIPPED (${skipped.length})`); skipped.forEach((s) => console.log("  " + s));
  console.log(`\nFAILED (${failed.length})`); failed.forEach((s) => console.log("  " + s));
}

main().catch((e) => { console.error(e); process.exit(1); });
