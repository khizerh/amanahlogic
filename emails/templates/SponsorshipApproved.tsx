import * as React from "react";
import { Text, Section } from "@react-email/components";
import { EmailLayout } from "../components/EmailLayout";
import { renderEmail } from "../../src/lib/email/render-email";

interface SponsorshipApprovedProps {
  /** The sponsor: whoever's card is charged. */
  recipientName: string;
  /** The member they asked to sponsor. */
  memberName: string;
  /** Regular dues per billing period, fees included. */
  amount: string;
  /** True when the first charge was made at approval; false when it waits for chargeDate. */
  chargedToday: boolean;
  /** "YYYY-MM-DD": the first charge date. Today's date when chargedToday. */
  chargeDate: string;
  planName: string;
  billingFrequency: "monthly" | "biannual" | "annual";
  /** e.g. "VISA ending 4242" */
  paymentMethodLabel: string;
  /** The sponsor will get a separate email to sign the agreement for the member. */
  sponsorSigns: boolean;
  portalUrl: string;
  organizationName?: string;
  language?: "en" | "fa";
}

const t = {
  en: {
    subtitle: "Sponsorship Approved",
    subject: (name: string, org: string) => `Approved: you now sponsor ${name} - ${org}`,
    greeting: (name: string) => `Assalamu Alaikum ${name},`,
    bodyNow: (name: string) =>
      `Your request to sponsor ${name} has been approved. The first dues payment was charged to your card on file today, and the membership will renew automatically from here on.`,
    bodyLater: (name: string, date: string) =>
      `Your request to sponsor ${name} has been approved. Nothing was charged today. The first dues payment will be charged to your card on file on ${date}, and the membership will renew automatically from there.`,
    amount: "Amount",
    charged: "Charged",
    firstCharge: "First charge",
    today: "Today",
    member: "Member",
    membership: "Membership",
    method: "Payment method",
    frequency: { monthly: "monthly", biannual: "every 6 months", annual: "yearly" },
    sign: (name: string) =>
      `One more step: you will get a separate email asking you to sign the membership agreement on behalf of ${name}.`,
    cta: "View Sponsored Members",
    contact: "If something looks wrong, please contact us.",
  },
  fa: {
    subtitle: "تأیید حمایت مالی",
    subject: (name: string, org: string) => `تأیید شد: شما اکنون حامی ${name} هستید - ${org}`,
    greeting: (name: string) => `السلام علیکم ${name} عزیز،`,
    bodyNow: (name: string) =>
      `درخواست شما برای پرداخت عضویت ${name} تأیید شد. اولین حق عضویت امروز از کارت شما برداشت شد و عضویت از این پس به صورت خودکار تمدید می‌شود.`,
    bodyLater: (name: string, date: string) =>
      `درخواست شما برای پرداخت عضویت ${name} تأیید شد. امروز مبلغی برداشت نشد. اولین حق عضویت در تاریخ ${date} از کارت شما برداشت می‌شود و عضویت از آن پس به صورت خودکار تمدید می‌شود.`,
    amount: "مبلغ",
    charged: "برداشت شد",
    firstCharge: "اولین پرداخت",
    today: "امروز",
    member: "عضو",
    membership: "عضویت",
    method: "روش پرداخت",
    frequency: { monthly: "ماهانه", biannual: "هر ۶ ماه", annual: "سالانه" },
    sign: (name: string) =>
      `یک قدم دیگر: ایمیل جداگانه‌ای برای امضای توافق‌نامه عضویت به نمایندگی از ${name} دریافت خواهید کرد.`,
    cta: "مشاهده اعضای تحت حمایت",
    contact: "اگر موردی نادرست است، لطفاً با ما تماس بگیرید.",
  },
};

function formatChargeDate(date: string, language: "en" | "fa"): string {
  // Gregorian in both languages: it has to match the date on the card statement.
  return new Date(date + "T12:00:00").toLocaleDateString(language === "fa" ? "fa-IR-u-ca-gregory" : "en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

function Row({ label, value, align }: { label: string; value: string; align: string }) {
  return (
    <tr>
      <td style={{ padding: "4px 0", color: "#666666" }}>{label}</td>
      <td
        style={{
          padding: "4px 0",
          textAlign: align as React.CSSProperties["textAlign"],
          fontWeight: 600,
          color: "#1e40af",
        }}
      >
        {value}
      </td>
    </tr>
  );
}

export function SponsorshipApprovedEmail(props: SponsorshipApprovedProps) {
  const {
    recipientName,
    memberName,
    amount,
    chargedToday,
    chargeDate,
    planName,
    billingFrequency,
    paymentMethodLabel,
    sponsorSigns,
    portalUrl,
    organizationName = "Our Organization",
    language = "en",
  } = props;
  const l = t[language];
  const date = formatChargeDate(chargeDate, language);
  const align = language === "fa" ? "left" : "right";

  return (
    <EmailLayout
      title={organizationName}
      subtitle={l.subtitle}
      previewText={l.subject(memberName, organizationName)}
      greeting={l.greeting(recipientName)}
      cta={{ label: l.cta, url: portalUrl }}
      language={language}
      footer={{ organization_name: organizationName }}
    >
      <Text style={styles.text}>{chargedToday ? l.bodyNow(memberName) : l.bodyLater(memberName, date)}</Text>
      <Section
        style={{
          backgroundColor: "#eff6ff",
          border: "1px solid #bfdbfe",
          borderRadius: "8px",
          padding: "16px",
          margin: "20px 0",
        }}
      >
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "14px" }}>
          <tbody>
            <Row label={l.member} value={memberName} align={align} />
            <Row label={l.membership} value={`${planName} (${l.frequency[billingFrequency]})`} align={align} />
            <Row label={l.amount} value={`$${amount}`} align={align} />
            <Row label={chargedToday ? l.charged : l.firstCharge} value={chargedToday ? l.today : date} align={align} />
            <Row label={l.method} value={paymentMethodLabel} align={align} />
          </tbody>
        </table>
      </Section>
      {sponsorSigns && <Text style={styles.text}>{l.sign(memberName)}</Text>}
      <Text style={styles.muted}>{l.contact}</Text>
    </EmailLayout>
  );
}

const styles = {
  text: { fontSize: "16px", lineHeight: "1.6", color: "#333333", margin: "0 0 16px" },
  muted: { fontSize: "14px", lineHeight: "1.6", color: "#666666", margin: "16px 0 0" },
};

export async function renderSponsorshipApproved(props: SponsorshipApprovedProps) {
  const lang = props.language ?? "en";
  const orgName = props.organizationName ?? "Our Organization";
  return renderEmail(<SponsorshipApprovedEmail {...props} />, t[lang].subject(props.memberName, orgName));
}

export default function SponsorshipApprovedPreview() {
  return (
    <SponsorshipApprovedEmail
      recipientName="Ahmad Khan"
      memberName="Amina Khan"
      amount="253.66"
      chargedToday={false}
      chargeDate="2027-01-01"
      planName="Single"
      billingFrequency="annual"
      paymentMethodLabel="VISA ending 4242"
      sponsorSigns
      portalUrl="https://example.com/portal/sponsored"
      organizationName="Masjid Muhajireen"
      language="en"
    />
  );
}
