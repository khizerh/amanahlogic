import * as React from "react";
import { Text, Section } from "@react-email/components";
import { EmailLayout } from "../components/EmailLayout";
import { renderEmail } from "../../src/lib/email/render-email";

interface UpcomingChargeProps {
  /** Who the email is addressed to: whoever's card is charged. */
  recipientName: string;
  /** Set when the recipient pays for someone else's membership. */
  payingForName?: string;
  amount: string;
  /** "YYYY-MM-DD" */
  chargeDate: string;
  planName: string;
  billingFrequency: "monthly" | "biannual" | "annual";
  /** e.g. "VISA ending 4242" */
  paymentMethodLabel: string;
  portalUrl: string;
  organizationName?: string;
  language?: "en" | "fa";
}

const t = {
  en: {
    subtitle: "Upcoming Payment",
    subject: (amount: string, date: string, org: string) => `Heads up: $${amount} on ${date} - ${org}`,
    greeting: (name: string) => `Assalamu Alaikum ${name},`,
    body: (date: string) =>
      `This is a heads up that your membership dues will be charged automatically on ${date}. There is nothing you need to do.`,
    bodyFor: (date: string, name: string) =>
      `This is a heads up that the membership dues you pay for ${name} will be charged automatically on ${date}. There is nothing you need to do.`,
    amount: "Amount",
    date: "Charge date",
    membership: "Membership",
    member: "Member",
    method: "Payment method",
    frequency: { monthly: "monthly", biannual: "every 6 months", annual: "yearly" },
    cta: "View My Membership",
    contact:
      "To use a different card or if something looks wrong, please contact us before the charge date.",
  },
  fa: {
    subtitle: "پرداخت پیش رو",
    subject: (amount: string, date: string, org: string) => `اطلاعیه: $${amount} در تاریخ ${date} - ${org}`,
    greeting: (name: string) => `السلام علیکم ${name} عزیز،`,
    body: (date: string) =>
      `به اطلاع می‌رسانیم که حق عضویت شما در تاریخ ${date} به صورت خودکار پرداخت خواهد شد. نیازی به هیچ اقدامی از طرف شما نیست.`,
    bodyFor: (date: string, name: string) =>
      `به اطلاع می‌رسانیم که حق عضویت ${name} که شما پرداخت می‌کنید در تاریخ ${date} به صورت خودکار پرداخت خواهد شد. نیازی به هیچ اقدامی از طرف شما نیست.`,
    amount: "مبلغ",
    date: "تاریخ پرداخت",
    membership: "عضویت",
    member: "عضو",
    method: "روش پرداخت",
    frequency: { monthly: "ماهانه", biannual: "هر ۶ ماه", annual: "سالانه" },
    cta: "مشاهده عضویت",
    contact:
      "اگر می‌خواهید از کارت دیگری استفاده کنید یا موردی نادرست است، لطفاً قبل از تاریخ پرداخت با ما تماس بگیرید.",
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

export function UpcomingChargeEmail(props: UpcomingChargeProps) {
  const {
    recipientName,
    payingForName,
    amount,
    chargeDate,
    planName,
    billingFrequency,
    paymentMethodLabel,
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
      previewText={l.subject(amount, date, organizationName)}
      greeting={l.greeting(recipientName)}
      cta={{ label: l.cta, url: portalUrl }}
      language={language}
      footer={{ organization_name: organizationName }}
    >
      <Text style={styles.text}>{payingForName ? l.bodyFor(date, payingForName) : l.body(date)}</Text>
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
            <Row label={l.amount} value={`$${amount}`} align={align} />
            <Row label={l.date} value={date} align={align} />
            {payingForName && <Row label={l.member} value={payingForName} align={align} />}
            <Row label={l.membership} value={`${planName} (${l.frequency[billingFrequency]})`} align={align} />
            <Row label={l.method} value={paymentMethodLabel} align={align} />
          </tbody>
        </table>
      </Section>
      <Text style={styles.muted}>{l.contact}</Text>
    </EmailLayout>
  );
}

const styles = {
  text: { fontSize: "16px", lineHeight: "1.6", color: "#333333", margin: "0 0 16px" },
  muted: { fontSize: "14px", lineHeight: "1.6", color: "#666666", margin: "16px 0 0" },
};

export async function renderUpcomingCharge(props: UpcomingChargeProps) {
  const lang = props.language ?? "en";
  const orgName = props.organizationName ?? "Our Organization";
  return renderEmail(
    <UpcomingChargeEmail {...props} />,
    t[lang].subject(props.amount, formatChargeDate(props.chargeDate, lang), orgName)
  );
}

export default function UpcomingChargePreview() {
  return (
    <UpcomingChargeEmail
      recipientName="Ahmad Khan"
      payingForName="Yusuf Khan"
      amount="253.66"
      chargeDate="2027-01-01"
      planName="Single"
      billingFrequency="annual"
      paymentMethodLabel="VISA ending 4242"
      portalUrl="https://example.com/portal"
      organizationName="Masjid Muhajireen"
      language="en"
    />
  );
}
