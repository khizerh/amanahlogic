"use client";

import { useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import Header from "@/components/Header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { TextMemberDialog } from "@/components/sms/TextMemberDialog";
import { PaymentDetailsSheet } from "@/components/payments/payment-details-sheet";
import { RecordMemberDuesDialog } from "@/components/payments/record-member-dues-dialog";
import { RecordOnboardingPaymentDialog } from "@/components/payments/record-onboarding-payment-dialog";
import { CollectPaymentDialog } from "@/components/payments/collect-payment-dialog";
import { ChargeCardSheet } from "@/components/payments/charge-card-sheet";
import { ChangeFrequencySheet } from "@/components/payments/change-frequency-sheet";
import { PaidThroughDialog } from "@/components/payments/paid-through-dialog";
import { ChangePlanDialog } from "@/components/payments/change-plan-dialog";
import { AssignPayerDialog } from "@/components/members/assign-payer-dialog";
import { PastDuesDialog } from "@/components/payments/past-dues-dialog";
import { monthsOwed, todayLocalYmd } from "@/lib/billing/arrears";
import Link from "next/link";
import {
  formatCurrency,
  formatDate,
  formatStatus,
  getStatusVariant,
  getEmailTemplateTypeLabel,
  getEmailStatusVariant,
} from "@/lib/utils/formatters";
import { formatPhoneNumber } from "@/lib/utils";
import { MemberWithMembership, Payment, EmailLog, CommunicationLanguage, Agreement, Child, OnboardingInviteWithMember, Plan } from "@/lib/types";
import { PhoneInput } from "@/components/ui/phone-input";
import { PaymentWithDetails } from "@/lib/database/payments";
import {
  CheckCircle2,
  Clock,
  FileText,
  AlertCircle,
  Send,
  XCircle,
  AlertTriangle,
  RefreshCw,
  Pause,
  Play,
  DollarSign,
  CreditCard,
  Calendar,
  Download,
  Shield,
  Edit,
  X,
  ChevronLeft,
  ChevronRight,
  Plus,
  Trash2,
  Users,
  UserMinus,
  UserPlus,
  MessageSquare,
  Link2,
} from "lucide-react";
import { toast } from "sonner";
import { formatPaymentMethodLabel } from "@/lib/utils/payment-method";
import {
  PAYER_RELATIONSHIPS,
  PAYER_RELATIONSHIP_LABELS,
  type PayerRelationship,
} from "@/lib/billing/platform-fee";

interface MemberDetailClientProps {
  initialMember: MemberWithMembership;
  initialPayments: Payment[];
  initialEmails: EmailLog[];
  initialAgreement: Agreement | null;
  agreementTemplateUrl: string | null;
  agreementSignUrl: string | null;
  onboardingInvite: OnboardingInviteWithMember | null;
  portalInviteUrl: string | null;
  passFeesToMember: boolean;
  /** One month of dues as the member is charged, fees included (dollars). */
  monthlyDuesCharge: number;
  /** The organization's active plans, for the Change Plan dialog. */
  plans: Plan[];
  payerMember: {
    id: string;
    firstName: string;
    middleName: string | null;
    lastName: string;
    hasEmail: boolean;
    hasCard: boolean;
  } | null;
  sponsoredMembers: Array<{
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
  }>;
  sponsoredPayments: Array<Payment & { forMemberName: string; forMemberId: string }>;
}

export function MemberDetailClient({
  initialMember,
  initialPayments,
  initialEmails,
  initialAgreement,
  agreementTemplateUrl,
  agreementSignUrl,
  onboardingInvite,
  portalInviteUrl: initialPortalInviteUrl,
  passFeesToMember,
  monthlyDuesCharge,
  plans,
  payerMember,
  sponsoredMembers,
  sponsoredPayments,
}: MemberDetailClientProps) {
  const router = useRouter();
  const memberData = initialMember;
  const memberEmails = initialEmails;

  // State for payment details sheet
  const [selectedPayment, setSelectedPayment] = useState<PaymentWithDetails | null>(null);
  const [detailsSheetOpen, setDetailsSheetOpen] = useState(false);

  // State for payment collection flow
  const [collectPaymentOpen, setCollectPaymentOpen] = useState(false);
  const [recordPaymentOpen, setRecordPaymentOpen] = useState(false);
  const [chargeCardOpen, setChargeCardOpen] = useState(false);
  const [onboardingPaymentOpen, setOnboardingPaymentOpen] = useState(false);
  const [textDialogOpen, setTextDialogOpen] = useState(false);

  // SMS consent (admin-recorded). Local copy so the toggle updates instantly.
  const [smsOptedInAt, setSmsOptedInAt] = useState<string | null>(initialMember.smsOptedInAt ?? null);
  const [isTogglingSms, setIsTogglingSms] = useState(false);

  // State for copying a card-setup link (admin enters card on member's behalf)
  const [isCopyingSetupLink, setIsCopyingSetupLink] = useState(false);

  // State for email details sheet
  const [selectedEmail, setSelectedEmail] = useState<EmailLog | null>(null);
  const [emailSheetOpen, setEmailSheetOpen] = useState(false);

  // State for change frequency sheet
  const [changeFrequencyOpen, setChangeFrequencyOpen] = useState(false);
  const [paidThroughOpen, setPaidThroughOpen] = useState(false);
  const [changePlanOpen, setChangePlanOpen] = useState(false);

  // State for agreement dialog
  const [agreementDialogOpen, setAgreementDialogOpen] = useState(false);
  const agreementUrl = initialAgreement?.pdfUrl || agreementTemplateUrl || null;

  // State for sending agreement
  const [isSendingAgreement, setIsSendingAgreement] = useState(false);
  const [currentSignUrl, setCurrentSignUrl] = useState<string | null>(agreementSignUrl);

  // State for sending portal link
  const [isSendingPortalLink, setIsSendingPortalLink] = useState(false);

  // State for changing the payer relationship (reprices the Stripe sub if the fee moves)
  const [isSavingRelationship, setIsSavingRelationship] = useState(false);

  // State for switching to manual payments
  const [isSwitchingToManual, setIsSwitchingToManual] = useState(false);

  // State for setting up recurring payment
  const [isSettingUpAutopay, setIsSettingUpAutopay] = useState(false);

  // State for resending Stripe payment link
  const [isResendingPaymentLink, setIsResendingPaymentLink] = useState(false);

  // Which card-setup action is waiting on the past-dues prompt
  const [pastDuesPrompt, setPastDuesPrompt] = useState<"resend" | "setup" | "copy" | "collect" | null>(null);
  const [isCollectingPastDues, setIsCollectingPastDues] = useState(false);

  // State for pausing/resuming subscription
  const [isManagingSubscription, setIsManagingSubscription] = useState(false);

  // State for payer management
  const [assignPayerOpen, setAssignPayerOpen] = useState(false);
  const [isRemovingPayer, setIsRemovingPayer] = useState(false);
  const [isStartingSponsorAutoPay, setIsStartingSponsorAutoPay] = useState(false);
  const [confirmSponsorAutoPay, setConfirmSponsorAutoPay] = useState(false);
  const [isSendingAgreementToSponsor, setIsSendingAgreementToSponsor] = useState(false);

  // State for sending portal invite
  const [isSendingPortalInvite, setIsSendingPortalInvite] = useState(false);
  const [portalInviteUrl, setPortalInviteUrl] = useState<string | null>(initialPortalInviteUrl);

  // State for enrollment fee inline editing
  const [isEditingEnrollmentFee, setIsEditingEnrollmentFee] = useState(false);
  const [enrollmentFeeValue, setEnrollmentFeeValue] = useState<string>(initialMember.membership?.enrollmentFeeStatus || "unpaid");
  const [isSavingEnrollmentFee, setIsSavingEnrollmentFee] = useState(false);

  // State for paid months inline editing
  const [isEditingPaidMonths, setIsEditingPaidMonths] = useState(false);
  const [paidMonthsValue, setPaidMonthsValue] = useState(initialMember.membership?.paidMonths || 0);
  const [isSavingPaidMonths, setIsSavingPaidMonths] = useState(false);

  // State for Start Onboarding
  const [isStartingOnboarding, setIsStartingOnboarding] = useState(false);

  // Pagination
  const PAGE_SIZE = 5;
  const [paymentsPage, setPaymentsPage] = useState(0);
  const paymentsTotal = initialPayments.length;
  const emailsTotal = memberEmails.length;
  const paginatedPayments = initialPayments.slice(paymentsPage * PAGE_SIZE, (paymentsPage + 1) * PAGE_SIZE);
  const recentEmails = memberEmails.slice(0, 3);
  const [emailsDialogOpen, setEmailsDialogOpen] = useState(false);

  // Sponsored payments pagination
  const [sponsoredPaymentsPage, setSponsoredPaymentsPage] = useState(0);
  const sponsoredPaymentsTotal = sponsoredPayments.length;
  const paginatedSponsoredPayments = sponsoredPayments.slice(
    sponsoredPaymentsPage * PAGE_SIZE,
    (sponsoredPaymentsPage + 1) * PAGE_SIZE
  );

  // State for inline editing
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [editForm, setEditForm] = useState<{
    email: string;
    phone: string;
    street: string;
    city: string;
    state: string;
    zip: string;
    preferredLanguage: CommunicationLanguage;
    emergencyName: string;
    emergencyPhone: string;
  }>({
    email: memberData.email || "",
    phone: memberData.phone,
    street: memberData.address.street,
    city: memberData.address.city,
    state: memberData.address.state,
    zip: memberData.address.zip,
    preferredLanguage: memberData.preferredLanguage,
    emergencyName: memberData.emergencyContact.name,
    emergencyPhone: memberData.emergencyContact.phone,
  });

  // State for household/covered members dialog
  const [householdDialogOpen, setHouseholdDialogOpen] = useState(false);
  const [isSavingHousehold, setIsSavingHousehold] = useState(false);
  const [householdForm, setHouseholdForm] = useState<{
    spouseName: string;
    children: Child[];
  }>({
    spouseName: memberData.spouseName || "",
    children: memberData.children || [],
  });

  // Callback to refresh data after payment is recorded
  const handlePaymentRecorded = useCallback(() => {
    // Revalidate the page to fetch fresh data from the server
    router.refresh();
  }, [router]);

  const { membership, plan } = memberData;

  // Send agreement to member
  const handleSendAgreement = useCallback(async () => {
    if (!membership) return;

    setIsSendingAgreement(true);
    try {
      const response = await fetch("/api/agreements/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          memberId: memberData.id,
          language: memberData.preferredLanguage,
          sendEmail: !!memberData.email,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to send agreement");
      }

      // Store the new sign URL
      if (result.signUrl) {
        setCurrentSignUrl(result.signUrl);
      }

      if (result.emailSent) {
        toast.success("Agreement sent! Check member's email.");
      } else {
        toast.success("Agreement link created", {
          description: memberData.email
            ? "Email not configured - copy the sign link manually."
            : "No email on file - copy the sign link to share manually.",
          action: {
            label: "Copy Link",
            onClick: () => {
              navigator.clipboard.writeText(result.signUrl);
              toast.info("Sign link copied to clipboard");
            },
          },
        });
      }

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send agreement");
    } finally {
      setIsSendingAgreement(false);
    }
  }, [membership, memberData.id, memberData.preferredLanguage, router]);

  // Email the agreement to this member's sponsor, who signs on their behalf.
  const handleSendAgreementToSponsor = useCallback(async () => {
    if (!membership || !payerMember) return;

    setIsSendingAgreementToSponsor(true);
    try {
      const response = await fetch("/api/agreements/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          memberId: memberData.id,
          recipient: "payer",
        }),
      });

      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Failed to send agreement");
      }

      if (result.signUrl) {
        setCurrentSignUrl(result.signUrl);
      }

      if (result.emailSent) {
        toast.success(`Agreement sent to ${payerMember.firstName} ${payerMember.lastName}`, {
          description: `They sign on behalf of ${memberData.firstName}.`,
        });
      } else {
        toast.success("Sponsor's signing link created", {
          description: "The email did not send. Copy the link and share it with the sponsor.",
          action: {
            label: "Copy Link",
            onClick: () => {
              navigator.clipboard.writeText(result.signUrl);
              toast.info("Sign link copied to clipboard");
            },
          },
        });
      }

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send agreement");
    } finally {
      setIsSendingAgreementToSponsor(false);
    }
  }, [membership, payerMember, memberData.id, memberData.firstName, router]);

  // Send Stripe portal link to member
  const handleSendPortalLink = useCallback(async () => {
    if (!membership) return;

    setIsSendingPortalLink(true);
    try {
      const response = await fetch("/api/stripe/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          memberId: memberData.id,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to send portal link");
      }

      if (result.emailSent) {
        toast.success("Portal link sent! Member can now update their payment method.");
      } else {
        toast.success("Portal link generated", {
          description: "Email not configured - copy the link manually.",
          action: {
            label: "Copy Link",
            onClick: () => {
              navigator.clipboard.writeText(result.portalUrl);
              toast.info("Portal link copied to clipboard");
            },
          },
        });
      }

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send portal link");
    } finally {
      setIsSendingPortalLink(false);
    }
  }, [membership, memberData.id, router]);

  // Send portal invite to member
  const handleSendPortalInvite = useCallback(async () => {
    setIsSendingPortalInvite(true);
    try {
      const response = await fetch("/api/members/invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          memberId: memberData.id,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to send invite");
      }

      setPortalInviteUrl(result.inviteUrl);

      if (result.emailSent) {
        toast.success(result.message || "Portal invite email sent!");
      } else {
        toast.success("Portal invite created", {
          description: "Email delivery failed - copy the link to share manually.",
          action: {
            label: "Copy Link",
            onClick: () => {
              navigator.clipboard.writeText(result.inviteUrl);
              toast.info("Invite link copied to clipboard");
            },
          },
        });
      }

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send invite");
    } finally {
      setIsSendingPortalInvite(false);
    }
  }, [memberData.id, router]);

  // Switch from Stripe recurring payments to manual payments
  const handleSwitchToManual = useCallback(async () => {
    if (!membership) return;

    setIsSwitchingToManual(true);
    try {
      const response = await fetch("/api/memberships/switch-to-manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to switch to manual payments");
      }

      if (result.alreadyManual) {
        toast.info("Member is already on manual payments");
      } else {
        toast.success("Switched to manual payments", {
          description: result.subscriptionCanceled
            ? "Stripe subscription has been cancelled. You can now record manual payments."
            : "Autopay has been disabled.",
        });
      }

      if (result.stripeWarning) {
        toast.warning("Stripe warning", { description: result.stripeWarning });
      }

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to switch to manual payments");
    } finally {
      setIsSwitchingToManual(false);
    }
  }, [membership, router]);

  // Set up recurring payment (send email to member with payment link)
  const handleSetupAutopay = useCallback(async (arrearsMonths?: number) => {
    if (!membership) return;

    setIsSettingUpAutopay(true);
    try {
      const response = await fetch("/api/stripe/send-payment-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          memberId: memberData.id,
          ...(arrearsMonths !== undefined && { arrearsMonths }),
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to set up autopay");
      }

      toast.success("Payment setup link sent!", {
        description: "The member will receive an email with a link to set up automatic payments.",
      });

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to set up autopay");
    } finally {
      setIsSettingUpAutopay(false);
    }
  }, [membership, memberData.id, router]);

  // Get a card-setup link and copy it — for members with no email, or when the
  // admin is entering the card themselves (elder handed over a card in person).
  const handleCopySetupLink = useCallback(async (arrearsMonths?: number) => {
    if (!membership) return;

    setIsCopyingSetupLink(true);
    try {
      const response = await fetch("/api/stripe/setup-autopay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          memberId: memberData.id,
          ...(arrearsMonths !== undefined && { arrearsMonths }),
        }),
      });

      const result = await response.json();

      if (!response.ok || !result.paymentUrl) {
        throw new Error(result.error || "Failed to create setup link");
      }

      try {
        await navigator.clipboard.writeText(result.paymentUrl);
        toast.success("Card setup link copied", {
          description: "Open it in a new tab to enter the card yourself, or send it to the member. It doesn't expire.",
          action: {
            label: "Open",
            onClick: () => window.open(result.paymentUrl, "_blank", "noopener"),
          },
          duration: 10000,
        });
      } catch {
        // Clipboard can be blocked (non-HTTPS / permissions) — fall back to opening it
        window.open(result.paymentUrl, "_blank", "noopener");
        toast.info("Card setup link opened in a new tab");
      }

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create setup link");
    } finally {
      setIsCopyingSetupLink(false);
    }
  }, [membership, memberData.id, router]);

  // Record / withdraw SMS consent on the member's behalf (in-person agreement)
  const handleToggleSmsConsent = useCallback(async (next: boolean) => {
    setIsTogglingSms(true);
    try {
      const response = await fetch(`/api/members/${memberData.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ smsConsent: next }),
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Failed to update SMS consent");
      }
      setSmsOptedInAt(result.member?.smsOptedInAt ?? (next ? new Date().toISOString() : null));
      toast.success(next ? "SMS enabled" : "SMS disabled", {
        description: next
          ? "Consent recorded — you can text this member now."
          : "This member will no longer receive texts.",
      });
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update SMS consent");
    } finally {
      setIsTogglingSms(false);
    }
  }, [memberData.id, router]);

  // Resend Stripe payment link to member via email
  const handleResendPaymentLink = useCallback(async (arrearsMonths?: number) => {
    if (!membership) return;

    setIsResendingPaymentLink(true);
    try {
      const response = await fetch("/api/stripe/send-payment-setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          memberId: memberData.id,
          ...(arrearsMonths !== undefined && { arrearsMonths }),
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to send payment link");
      }

      toast.success("Payment link sent!", {
        description: "The member will receive an email with a Stripe checkout link.",
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send payment link");
    } finally {
      setIsResendingPaymentLink(false);
    }
  }, [membership, memberData.id]);

  // Collect past dues from a member already on auto-pay: charges the card on
  // file for N months and waives the rest. No link involved.
  const handleCollectPastDues = useCallback(async (arrearsMonths?: number) => {
    if (!membership) return;

    setIsCollectingPastDues(true);
    try {
      const response = await fetch("/api/stripe/collect-past-dues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          memberId: memberData.id,
          ...(arrearsMonths !== undefined && { arrearsMonths }),
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to collect past dues");
      }

      const r = result.result as { chargedMonths: number; chargeAmountCents: number; waivedMonths: number; status: string };
      const parts: string[] = [];
      if (r.chargedMonths > 0) {
        parts.push(`${r.status === "processing" ? "Charging" : "Charged"} ${formatCurrency(r.chargeAmountCents / 100)} for ${r.chargedMonths} ${r.chargedMonths === 1 ? "month" : "months"}`);
      }
      if (r.waivedMonths > 0) {
        parts.push(`waived ${r.waivedMonths} ${r.waivedMonths === 1 ? "month" : "months"}`);
      }
      toast.success("Past dues settled", {
        description: `${parts.join(", ")}. Next payment due ${formatDate(result.nextPaymentDue)}.`,
      });

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to collect past dues");
    } finally {
      setIsCollectingPastDues(false);
    }
  }, [membership, memberData.id, router]);

  // Past-dues gate. When the member is behind, every card-setup action asks
  // how many months to collect before the link goes out; otherwise it fires
  // straight away. Default is everything owed; admins can only waive.
  const owedMonths = monthsOwed(membership?.nextPaymentDue, todayLocalYmd());
  const runLinkAction = useCallback(
    (action: "resend" | "setup" | "copy" | "collect", arrearsMonths?: number) => {
      setPastDuesPrompt(null);
      if (action === "resend") return handleResendPaymentLink(arrearsMonths);
      if (action === "setup") return handleSetupAutopay(arrearsMonths);
      if (action === "collect") return handleCollectPastDues(arrearsMonths);
      return handleCopySetupLink(arrearsMonths);
    },
    [handleResendPaymentLink, handleSetupAutopay, handleCopySetupLink, handleCollectPastDues]
  );
  const startLinkAction = useCallback(
    (action: "resend" | "setup" | "copy") => {
      if (owedMonths > 0) {
        setPastDuesPrompt(action);
        return;
      }
      void runLinkAction(action);
    },
    [owedMonths, runLinkAction]
  );

  // Pause or resume subscription
  const handleSubscriptionAction = useCallback(async (action: "pause" | "resume") => {
    if (!membership) return;

    setIsManagingSubscription(true);
    try {
      const response = await fetch("/api/stripe/subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          membershipId: membership.id,
          action,
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || `Failed to ${action} subscription`);
      }

      toast.success(
        action === "pause" ? "Subscription paused" : "Subscription resumed",
        {
          description: action === "pause"
            ? "Billing has been paused. No charges will be made until resumed."
            : "Billing has resumed. Charges will continue as normal.",
        }
      );

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to ${action} subscription`);
    } finally {
      setIsManagingSubscription(false);
    }
  }, [membership, router]);

  // Remove payer
  const handleRemovePayer = useCallback(async () => {
    if (!membership) return;

    setIsRemovingPayer(true);
    try {
      const response = await fetch("/api/memberships/payer", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ membershipId: membership.id }),
      });

      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Failed to remove payer");
      }

      toast.success("Payer removed", {
        description: "Subscription cancelled. Member is now on manual payments.",
      });

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to remove payer");
    } finally {
      setIsRemovingPayer(false);
    }
  }, [membership, router]);

  // Start auto-pay on the sponsor's card for a member whose sponsor was
  // assigned before they had one. Same API as Assign Payer, same payer.
  const handleStartSponsorAutoPay = useCallback(async () => {
    if (!membership || !payerMember) return;

    setIsStartingSponsorAutoPay(true);
    try {
      const response = await fetch("/api/memberships/payer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ membershipId: membership.id, payerMemberId: payerMember.id }),
      });

      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Failed to start auto-pay");
      }

      if (result.subscriptionCreated) {
        toast.success("Auto-pay started on the sponsor's card", {
          description:
            result.subscriptionStatus === "trialing"
              ? "The first charge is on this member's next due date."
              : "The first dues payment was charged now.",
        });
      } else {
        toast.success("Payment link sent to the sponsor", {
          description: "They have no card on file yet.",
        });
      }

      setConfirmSponsorAutoPay(false);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start auto-pay");
    } finally {
      setIsStartingSponsorAutoPay(false);
    }
  }, [membership, payerMember, router]);

  // Change who this member is to their payer. The API reprices a live
  // subscription when the platform fee changes, and refuses if Stripe fails.
  const handleChangeRelationship = useCallback(async (value: PayerRelationship) => {
    if (!membership || value === membership.payerRelationship) return;
    setIsSavingRelationship(true);
    try {
      const response = await fetch(`/api/memberships/${membership.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ payerRelationship: value }),
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Failed to update relationship");
      }
      toast.success(
        result.stripeUpdated
          ? "Relationship updated. New platform fee applies from the next billing cycle."
          : "Relationship updated"
      );
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update relationship");
    } finally {
      setIsSavingRelationship(false);
    }
  }, [membership, router]);

  // Save enrollment fee status
  const handleSaveEnrollmentFee = useCallback(async () => {
    if (!membership) return;
    setIsSavingEnrollmentFee(true);
    try {
      const response = await fetch(`/api/memberships/${membership.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enrollmentFeeStatus: enrollmentFeeValue }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || "Failed to update");
      }
      toast.success("Enrollment fee status updated");
      setIsEditingEnrollmentFee(false);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update");
    } finally {
      setIsSavingEnrollmentFee(false);
    }
  }, [membership, enrollmentFeeValue, router]);

  // Save paid months
  const handleSavePaidMonths = useCallback(async () => {
    if (!membership) return;
    setIsSavingPaidMonths(true);
    try {
      const response = await fetch(`/api/memberships/${membership.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paidMonths: paidMonthsValue }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || "Failed to update");
      }
      toast.success("Paid months updated");
      setIsEditingPaidMonths(false);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update");
    } finally {
      setIsSavingPaidMonths(false);
    }
  }, [membership, paidMonthsValue, router]);

  // Start onboarding for returning member
  const handleStartOnboarding = useCallback(async () => {
    if (!membership) return;
    setIsStartingOnboarding(true);
    try {
      const response = await fetch(`/api/memberships/${membership.id}/onboard`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const result = await response.json();

      if (response.status === 409) {
        toast.info("Onboarding has already been started for this member");
        router.refresh();
        return;
      }

      if (!response.ok) {
        throw new Error(result.error || "Failed to start onboarding");
      }

      if (result.errors && result.errors.length > 0) {
        toast.warning(`Onboarding started, but some steps had issues: ${result.errors.join(", ")}`);
      } else {
        toast.success("Onboarding started! Welcome email, agreement, and portal invite have been sent.");
      }

      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start onboarding");
    } finally {
      setIsStartingOnboarding(false);
    }
  }, [membership, router]);

  const handleStartEdit = () => {
    setEditForm({
      email: memberData.email || "",
      phone: formatPhoneNumber(memberData.phone),
      street: memberData.address.street,
      city: memberData.address.city,
      state: memberData.address.state,
      zip: memberData.address.zip,
      preferredLanguage: memberData.preferredLanguage,
      emergencyName: memberData.emergencyContact.name,
      emergencyPhone: formatPhoneNumber(memberData.emergencyContact.phone),
    });
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
  };

  const handleSaveEdit = async () => {
    setIsSaving(true);
    try {
      const response = await fetch(`/api/members/${memberData.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: editForm.email || null,
          phone: editForm.phone,
          address: {
            street: editForm.street,
            city: editForm.city,
            state: editForm.state,
            zip: editForm.zip,
          },
          preferredLanguage: editForm.preferredLanguage,
          emergencyContact: {
            name: editForm.emergencyName,
            phone: editForm.emergencyPhone,
          },
        }),
      });

      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || "Failed to update");
      }

      toast.success("Contact information updated");
      setIsEditing(false);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update member");
    } finally {
      setIsSaving(false);
    }
  };

  const addHouseholdChild = () => {
    setHouseholdForm({
      ...householdForm,
      children: [
        ...householdForm.children,
        { id: crypto.randomUUID(), name: "", dateOfBirth: "" },
      ],
    });
  };

  const updateHouseholdChild = (childId: string, field: "name" | "dateOfBirth", value: string) => {
    setHouseholdForm({
      ...householdForm,
      children: householdForm.children.map(c =>
        c.id === childId ? { ...c, [field]: value } : c
      ),
    });
  };

  const removeHouseholdChild = (childId: string) => {
    setHouseholdForm({
      ...householdForm,
      children: householdForm.children.filter(c => c.id !== childId),
    });
  };

  const handleSaveHousehold = async () => {
    setIsSavingHousehold(true);
    try {
      const response = await fetch(`/api/members/${memberData.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          spouseName: householdForm.spouseName || null,
          children: householdForm.children.filter(c => c.name.trim() !== ""),
        }),
      });

      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || "Failed to update");
      }

      toast.success("Covered members updated");
      setHouseholdDialogOpen(false);
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update covered members");
    } finally {
      setIsSavingHousehold(false);
    }
  };

  // Transform to PaymentWithDetails for the sheet
  const handleViewPayment = (payment: Payment) => {
    if (!membership) return;
    const paymentWithDetails: PaymentWithDetails = {
      ...payment,
      member: {
        id: memberData.id,
        firstName: memberData.firstName,
        middleName: memberData.middleName,
        lastName: memberData.lastName,
        email: memberData.email,
      },
      membership: {
        id: membership.id,
        status: membership.status,
        paidMonths: membership.paidMonths,
        billingFrequency: membership.billingFrequency,
        plan: plan ? {
          id: plan.id,
          name: plan.name,
          type: plan.type,
        } : null,
      },
    };
    setSelectedPayment(paymentWithDetails);
    setDetailsSheetOpen(true);
  };

  const handleViewEmail = (email: EmailLog) => {
    setSelectedEmail(email);
    setEmailSheetOpen(true);
  };

  const getEmailStatusIcon = (status: string) => {
    switch (status) {
      case "delivered":
        return <CheckCircle2 className="h-4 w-4 text-green-600" />;
      case "sent":
        return <Send className="h-4 w-4 text-blue-600" />;
      case "failed":
        return <XCircle className="h-4 w-4 text-red-600" />;
      case "bounced":
        return <AlertTriangle className="h-4 w-4 text-amber-600" />;
      case "queued":
        return <Clock className="h-4 w-4 text-gray-400" />;
      default:
        return null;
    }
  };

  const progressPercent = membership ? Math.min((membership.paidMonths / 60) * 100, 100) : 0;
  const monthsRemaining = membership ? Math.max(60 - membership.paidMonths, 0) : 60;
  const isEligible = membership ? membership.paidMonths >= 60 : false;

  const duesAmount = plan
    ? membership?.billingFrequency === "monthly"
      ? plan.pricing.monthly
      : membership?.billingFrequency === "biannual"
      ? plan.pricing.biannual
      : plan.pricing.annual
    : 0;

  const getBillingLabel = (frequency: string) => {
    switch (frequency) {
      case "monthly":
        return "Monthly";
      case "biannual":
        return "Bi-Annual";
      case "annual":
        return "Annual";
      default:
        return frequency;
    }
  };

  const getOrdinalSuffix = (n: number) => {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return s[(v - 20) % 10] || s[v] || s[0];
  };

  const calculateAge = (dateOfBirth: string): number => {
    const today = new Date();
    const birthDate = new Date(dateOfBirth);
    let age = today.getFullYear() - birthDate.getFullYear();
    const monthDiff = today.getMonth() - birthDate.getMonth();
    if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
      age--;
    }
    return age;
  };

  const getPlanBadgeVariant = (planType: string): "info" | "refunded" | "warning" | "inactive" => {
    switch (planType) {
      case "single":
        return "info";
      case "married":
        return "refunded";
      case "widow":
        return "warning";
      default:
        return "inactive";
    }
  };

  const getPaymentTypeBadge = (type: string) => {
    switch (type) {
      case "enrollment_fee":
        return <Badge variant="refunded">Enrollment Fee</Badge>;
      case "dues":
        return <Badge variant="info">Dues</Badge>;
      case "back_dues":
        return <Badge variant="warning">Back Dues</Badge>;
      default:
        return <Badge variant="inactive">{type}</Badge>;
    }
  };

  const getPaymentMethodBadge = (method: string | null, stripePaymentMethodType?: string | null) => {
    if (!method) return <Badge variant="outline">-</Badge>;
    switch (method) {
      case "stripe":
        if (stripePaymentMethodType === "us_bank_account") return <Badge variant="outline">Stripe · ACH</Badge>;
        if (stripePaymentMethodType === "link") return <Badge variant="outline">Stripe · Link</Badge>;
        if (stripePaymentMethodType === "card") return <Badge variant="outline">Stripe · Card</Badge>;
        return <Badge variant="outline">Stripe</Badge>;
      case "card":
        return <Badge variant="outline">Card</Badge>;
      case "ach":
        return <Badge variant="outline">ACH</Badge>;
      case "cash":
        return <Badge variant="outline">Cash</Badge>;
      case "check":
        return <Badge variant="outline">Check</Badge>;
      case "zelle":
        return <Badge variant="outline">Zelle</Badge>;
      default:
        return <Badge variant="outline">{method}</Badge>;
    }
  };

  return (
    <>
      <Header />
      <div className="min-h-screen">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 py-8">
          {/* Breadcrumb */}
          <Breadcrumb className="mb-6">
            <BreadcrumbList>
              <BreadcrumbItem>
                <BreadcrumbLink asChild>
                  <Link href="/members">Members</Link>
                </BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                <BreadcrumbPage>
                  {memberData.firstName} {memberData.middleName ? `${memberData.middleName} ` : ''}{memberData.lastName}
                </BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>

          {/* Header Section */}
          <div className="mb-8">
            <div className="flex items-start justify-between">
              <div>
                <h1 className="text-3xl font-bold">
                  {memberData.firstName} {memberData.middleName ? `${memberData.middleName} ` : ''}{memberData.lastName}
                </h1>
                {membership && (
                  <Badge
                    variant={getStatusVariant(membership.status)}
                    className="mt-2"
                  >
                    {formatStatus(membership.status)}
                  </Badge>
                )}
              </div>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setTextDialogOpen(true)} disabled={!memberData.phone}>
                  <MessageSquare className="h-4 w-4 mr-1" /> Text
                </Button>
              <Button variant="default" onClick={() => {
                // If onboarding invite is still pending, check if there's actually anything left to collect
                if (onboardingInvite && onboardingInvite.status === "pending") {
                  const hasCompletedDues = initialPayments.some(p => p.type === "dues" && p.status === "completed");
                  const hasCompletedEnrollment = initialPayments.some(p => p.type === "enrollment_fee" && p.status === "completed");
                  const needsEnrollment = onboardingInvite.includesEnrollmentFee && !onboardingInvite.enrollmentFeePaidAt && !hasCompletedEnrollment;
                  const needsDues = !onboardingInvite.duesPaidAt && !hasCompletedDues;

                  if (needsEnrollment || needsDues) {
                    setOnboardingPaymentOpen(true);
                    return;
                  }
                }

                // If member has a card on file, show the choice dialog; otherwise go straight to record payment
                const hasCardOnFile = membership?.autoPayEnabled && membership?.paymentMethod;
                if (hasCardOnFile) {
                  setCollectPaymentOpen(true);
                } else {
                  setRecordPaymentOpen(true);
                }
              }}>
                Collect Payment
              </Button>
              </div>
            </div>
          </div>

          {/* No Membership Warning */}
          {!membership && (
            <Card className="mb-6 border-amber-200 bg-amber-50">
              <CardContent className="py-6">
                <div className="flex items-center gap-3">
                  <AlertCircle className="h-6 w-6 text-amber-600" />
                  <div>
                    <p className="font-medium text-amber-900">No Active Membership</p>
                    <p className="text-sm text-amber-700">
                      This member does not have an active membership yet.
                    </p>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          <div className="grid gap-6 md:grid-cols-2 mb-6">
            {/* Membership Card */}
            {membership && plan && (
              <Card>
                <CardHeader>
                  <CardTitle>Membership</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <p className="text-sm text-muted-foreground">Plan</p>
                      <Badge variant={getPlanBadgeVariant(plan.type)}>{plan.name}</Badge>
                    </div>
                    <div>
                      <p className="text-sm text-muted-foreground">Join Date</p>
                      <p className="font-medium">{formatDate(membership.joinDate)}</p>
                    </div>
                    <div>
                      <p className="text-sm text-muted-foreground">Enrollment Fee</p>
                      {isEditingEnrollmentFee ? (
                        <div className="flex items-center gap-2 mt-1">
                          <Select
                            value={enrollmentFeeValue}
                            onValueChange={setEnrollmentFeeValue}
                          >
                            <SelectTrigger className="h-8 w-[120px]">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="unpaid">Not Paid</SelectItem>
                              <SelectItem value="waived">Waived</SelectItem>
                              <SelectItem value="paid">Paid</SelectItem>
                            </SelectContent>
                          </Select>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={handleSaveEnrollmentFee}
                            disabled={isSavingEnrollmentFee}
                          >
                            {isSavingEnrollmentFee ? (
                              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CheckCircle2 className="h-3.5 w-3.5 text-green-600" />
                            )}
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => {
                              setEnrollmentFeeValue(membership.enrollmentFeeStatus);
                              setIsEditingEnrollmentFee(false);
                            }}
                            disabled={isSavingEnrollmentFee}
                          >
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1">
                          <p className="font-medium">
                            {membership.enrollmentFeeStatus === "paid" ? (
                              <span className="text-green-700">Paid</span>
                            ) : membership.enrollmentFeeStatus === "waived" ? (
                              <span className="text-blue-700">Waived</span>
                            ) : (
                              <span className="text-amber-700">Not Paid</span>
                            )}
                          </p>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-6 w-6"
                            onClick={() => {
                              setEnrollmentFeeValue(membership.enrollmentFeeStatus);
                              setIsEditingEnrollmentFee(true);
                            }}
                          >
                            <Edit className="h-3 w-3" />
                          </Button>
                        </div>
                      )}
                    </div>
                    <div>
                      <p className="text-sm text-muted-foreground">Agreement</p>
                      <div className="flex items-center gap-2">
                        {membership.agreementSignedAt ? (
                          <>
                            <CheckCircle2 className="h-4 w-4 text-green-600" />
                            <button
                              onClick={() => setAgreementDialogOpen(true)}
                              className="text-sm font-medium text-green-700 hover:underline"
                            >
                              Signed
                            </button>
                          </>
                        ) : (
                          <div className="space-y-2 w-full">
                            <span className="text-sm font-medium text-amber-700">Awaiting Signature</span>
                            <div className="flex gap-2">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={handleSendAgreement}
                                disabled={isSendingAgreement}
                                className="h-7 text-xs"
                              >
                                {isSendingAgreement ? (
                                  <>
                                    <RefreshCw className="h-3 w-3 mr-1 animate-spin" />
                                    {memberData.email ? "Sending..." : "Creating..."}
                                  </>
                                ) : (
                                  memberData.email ? "Resend Link" : "Create Link"
                                )}
                              </Button>
                              {membership.payerMemberId && payerMember?.hasEmail && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={handleSendAgreementToSponsor}
                                  disabled={isSendingAgreementToSponsor}
                                  className="h-7 text-xs"
                                  title={`Email it to ${payerMember.firstName} ${payerMember.lastName}, who signs on this member's behalf`}
                                >
                                  {isSendingAgreementToSponsor ? (
                                    <>
                                      <RefreshCw className="h-3 w-3 mr-1 animate-spin" />
                                      Sending...
                                    </>
                                  ) : (
                                    "Send to Sponsor"
                                  )}
                                </Button>
                              )}
                              {currentSignUrl && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    navigator.clipboard.writeText(currentSignUrl);
                                    toast.success("Sign link copied to clipboard");
                                  }}
                                  className="h-7 text-xs"
                                >
                                  Copy Link
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                    <div>
                      <p className="text-sm text-muted-foreground">Member Portal</p>
                      <div className="flex items-center gap-2">
                        {memberData.userId ? (
                          <>
                            <CheckCircle2 className="h-4 w-4 text-green-600" />
                            <span className="text-sm font-medium text-green-700">Enrolled</span>
                          </>
                        ) : (
                          <div className="space-y-2 w-full">
                            <span className="text-sm font-medium text-amber-700">Not Enrolled</span>
                            <div className="flex gap-2">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={handleSendPortalInvite}
                                disabled={isSendingPortalInvite || !memberData.email}
                                className="h-7 text-xs"
                              >
                                {isSendingPortalInvite ? (
                                  <>
                                    <RefreshCw className="h-3 w-3 mr-1 animate-spin" />
                                    Sending...
                                  </>
                                ) : (
                                  "Send Invite"
                                )}
                              </Button>
                              {!memberData.email && <p className="text-xs text-amber-600">Requires email address</p>}
                              {portalInviteUrl && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    navigator.clipboard.writeText(portalInviteUrl);
                                    toast.success("Invite link copied to clipboard");
                                  }}
                                  className="h-7 text-xs"
                                >
                                  Copy Link
                                </Button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Covered Members */}
                  <div className="mt-4 pt-4 border-t">
                    <div className="flex items-center justify-between mb-2">
                      <p className="text-sm text-muted-foreground">Covered Members</p>
                      <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => {
                        setHouseholdForm({
                          spouseName: memberData.spouseName || "",
                          children: memberData.children ? memberData.children.map(c => ({ ...c })) : [],
                        });
                        setHouseholdDialogOpen(true);
                      }}>
                        <Edit className="h-4 w-4" />
                      </Button>
                    </div>
                    {memberData.spouseName || memberData.children.length > 0 ? (
                      <div className="space-y-1">
                        {memberData.spouseName && (
                          <div className="flex items-center justify-between text-sm">
                            <span className="font-medium">{memberData.spouseName}</span>
                            <span className="text-muted-foreground">Spouse</span>
                          </div>
                        )}
                        {memberData.children.map((child) => {
                          const age = calculateAge(child.dateOfBirth);
                          return (
                            <div key={child.id} className="flex items-center justify-between text-sm">
                              <span className="font-medium">{child.name}</span>
                              <span className="text-muted-foreground">
                                {age} {age === 1 ? "yr" : "yrs"}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">No covered members</p>
                    )}
                  </div>
                </CardContent>
              </Card>
            )}

            {/* Contact Information Card */}
            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-4">
                <CardTitle>Contact Information</CardTitle>
                {!isEditing ? (
                  <Button variant="ghost" size="icon" onClick={handleStartEdit}>
                    <Edit className="h-4 w-4" />
                  </Button>
                ) : (
                  <div className="flex gap-2">
                    <Button variant="ghost" size="sm" onClick={handleCancelEdit} disabled={isSaving}>
                      <X className="h-4 w-4 mr-2" />
                      Cancel
                    </Button>
                    <Button size="sm" onClick={handleSaveEdit} disabled={isSaving}>
                      {isSaving ? (
                        <>
                          <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                          Saving...
                        </>
                      ) : (
                        "Save"
                      )}
                    </Button>
                  </div>
                )}
              </CardHeader>
              <CardContent>
                {!isEditing ? (
                  <div className="grid gap-6 sm:grid-cols-2">
                    <div className="space-y-3">
                      <div>
                        <p className="text-sm text-muted-foreground">Email</p>
                        <p className={`font-medium ${!memberData.email ? "text-muted-foreground italic" : ""}`}>
                          {memberData.email || "No email on file"}
                        </p>
                      </div>
                      <div>
                        <p className="text-sm text-muted-foreground">Phone</p>
                        {memberData.phone ? (
                          <button
                            type="button"
                            onClick={() => setTextDialogOpen(true)}
                            className="font-medium text-brand-teal hover:underline inline-flex items-center gap-1.5 group"
                            title="Text this member"
                          >
                            {formatPhoneNumber(memberData.phone)}
                            <MessageSquare className="h-3.5 w-3.5 opacity-0 group-hover:opacity-70 transition-opacity" />
                          </button>
                        ) : (
                          <p className="font-medium text-muted-foreground italic">No phone on file</p>
                        )}
                      </div>
                      <div>
                        <p className="text-sm text-muted-foreground">Text Messages</p>
                        {memberData.smsOptedOutAt ? (
                          <div>
                            <p className="font-medium text-amber-700">Opted out (replied STOP)</p>
                            <p className="text-xs text-muted-foreground">
                              {formatDate(memberData.smsOptedOutAt)} · they must text START to resume
                            </p>
                          </div>
                        ) : smsOptedInAt ? (
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="font-medium text-green-700">Enabled</p>
                            <span className="text-xs text-muted-foreground">since {formatDate(smsOptedInAt)}</span>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-6 px-2 text-xs text-muted-foreground"
                              onClick={() => handleToggleSmsConsent(false)}
                              disabled={isTogglingSms}
                            >
                              Disable
                            </Button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 flex-wrap">
                            <p className="font-medium text-amber-700">Not enabled</p>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-6 px-2 text-xs"
                              onClick={() => handleToggleSmsConsent(true)}
                              disabled={isTogglingSms || !memberData.phone}
                              title="Record that this member agreed to receive texts"
                            >
                              {isTogglingSms ? <RefreshCw className="h-3 w-3 animate-spin" /> : "Enable SMS"}
                            </Button>
                          </div>
                        )}
                      </div>
                      <div>
                        <p className="text-sm text-muted-foreground">Preferred Language</p>
                        <p className="font-medium">
                          {memberData.preferredLanguage === "fa" ? "Farsi" : "English"}
                        </p>
                      </div>
                    </div>
                    <div className="space-y-3">
                      <div>
                        <p className="text-sm text-muted-foreground">Address</p>
                        <p className="font-medium">{memberData.address.street}</p>
                        <p className="font-medium">
                          {memberData.address.city}, {memberData.address.state}{" "}
                          {memberData.address.zip}
                        </p>
                      </div>
                      <div>
                        <p className="text-sm text-muted-foreground">Emergency Contact</p>
                        <p className="font-medium">{memberData.emergencyContact.name}</p>
                        <p className="text-sm text-muted-foreground">
                          {formatPhoneNumber(memberData.emergencyContact.phone)}
                        </p>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="grid gap-6 sm:grid-cols-2">
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <Label htmlFor="email">Email</Label>
                        <Input
                          id="email"
                          type="email"
                          value={editForm.email}
                          onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                          placeholder="email@example.com (optional)"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="phone">Phone</Label>
                        <PhoneInput
                          id="phone"
                          value={editForm.phone}
                          onChange={(value) => setEditForm({ ...editForm, phone: value })}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="language">Preferred Language</Label>
                        <Select
                          value={editForm.preferredLanguage}
                          onValueChange={(value) => setEditForm({ ...editForm, preferredLanguage: value as "en" | "fa" })}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="en">English</SelectItem>
                            <SelectItem value="fa">Farsi</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <Label htmlFor="street">Street Address</Label>
                        <Input
                          id="street"
                          value={editForm.street}
                          onChange={(e) => setEditForm({ ...editForm, street: e.target.value })}
                        />
                      </div>
                      <div className="grid grid-cols-3 gap-2">
                        <div className="space-y-2 col-span-1">
                          <Label htmlFor="city">City</Label>
                          <Input
                            id="city"
                            value={editForm.city}
                            onChange={(e) => setEditForm({ ...editForm, city: e.target.value })}
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="state">State</Label>
                          <Input
                            id="state"
                            value={editForm.state}
                            onChange={(e) => setEditForm({ ...editForm, state: e.target.value })}
                          />
                        </div>
                        <div className="space-y-2">
                          <Label htmlFor="zip">Zip</Label>
                          <Input
                            id="zip"
                            value={editForm.zip}
                            onChange={(e) => setEditForm({ ...editForm, zip: e.target.value })}
                          />
                        </div>
                      </div>
                      <div className="space-y-2">
                        <Label>Emergency Contact</Label>
                        <Input
                          placeholder="Name"
                          value={editForm.emergencyName}
                          onChange={(e) => setEditForm({ ...editForm, emergencyName: e.target.value })}
                          className="mb-2"
                        />
                        <PhoneInput
                          placeholder="Phone"
                          value={editForm.emergencyPhone}
                          onChange={(value) => setEditForm({ ...editForm, emergencyPhone: value })}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          </div>

          {/* Billing & Payments */}
          {membership && plan && (
            <Card className="mb-6">
              <CardHeader>
                <CardTitle>Billing & Payments</CardTitle>
              </CardHeader>
              <CardContent>
                {/* Eligibility Progress */}
                <div className="mb-6 pb-6 border-b">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm text-muted-foreground">Eligibility Progress</span>
                    {isEligible ? (
                      <span className="text-xs text-green-600 flex items-center gap-1">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        Eligible since {formatDate(membership.eligibleDate)}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">
                        {monthsRemaining} months to go
                      </span>
                    )}
                  </div>
                  <Progress value={progressPercent} className="h-2" />
                  {isEditingPaidMonths ? (
                    <div className="flex items-center gap-2 mt-2">
                      <Input
                        type="number"
                        min={0}
                        max={720}
                        value={paidMonthsValue}
                        onChange={(e) => setPaidMonthsValue(parseInt(e.target.value) || 0)}
                        className="h-8 w-20"
                      />
                      <span className="text-sm text-muted-foreground">/60 months</span>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        onClick={handleSavePaidMonths}
                        disabled={isSavingPaidMonths}
                      >
                        {isSavingPaidMonths ? (
                          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5 text-green-600" />
                        )}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        onClick={() => {
                          setPaidMonthsValue(membership.paidMonths);
                          setIsEditingPaidMonths(false);
                        }}
                        disabled={isSavingPaidMonths}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1 mt-2">
                      <p className="text-sm font-medium">{membership.paidMonths}/60 months</p>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6"
                        onClick={() => {
                          setPaidMonthsValue(membership.paidMonths);
                          setIsEditingPaidMonths(true);
                        }}
                      >
                        <Edit className="h-3 w-3" />
                      </Button>
                    </div>
                  )}
                </div>

                {/* Sponsor Indicator */}
                {membership.payerMemberId && payerMember && (
                  <div className="mb-6 pb-6 border-b">
                    <div className="flex flex-wrap items-center gap-2">
                      <Shield className="h-4 w-4 text-blue-600" />
                      <span className="text-sm text-muted-foreground">Sponsored by</span>
                      <a href={`/members/${payerMember.id}`} className="font-medium text-blue-600 hover:underline">
                        {payerMember.firstName} {payerMember.middleName ? `${payerMember.middleName} ` : ''}{payerMember.lastName}
                      </a>
                      <span className="text-sm text-muted-foreground">&middot; this member is their</span>
                      <Select
                        value={membership.payerRelationship ?? ""}
                        onValueChange={(v) => handleChangeRelationship(v as PayerRelationship)}
                        disabled={isSavingRelationship}
                      >
                        <SelectTrigger className="h-8 w-[130px]" title="Child sponsorships may get a reduced platform fee">
                          <SelectValue placeholder="Not set" />
                        </SelectTrigger>
                        <SelectContent>
                          {PAYER_RELATIONSHIPS.map((r) => (
                            <SelectItem key={r} value={r}>
                              {PAYER_RELATIONSHIP_LABELS[r]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {isSavingRelationship && <RefreshCw className="h-4 w-4 animate-spin text-muted-foreground" />}
                      {!membership.payerRelationship && (
                        <span className="text-xs text-amber-700">Set the relationship so the right platform fee applies.</span>
                      )}
                    </div>
                  </div>
                )}

                {/* Sponsor Awaiting Setup */}
                {membership.payerMemberId && !membership.autoPayEnabled && payerMember && (
                  <div className="mb-6 pb-6 border-b">
                    <div className="flex items-center gap-2 px-3 py-2 bg-amber-50 text-amber-800 rounded-md">
                      <AlertCircle className="h-4 w-4" />
                      <span className="text-sm">
                        {payerMember.hasCard ? "Auto-pay has not started. Sponsor " : "Awaiting payment setup from sponsor "}
                        <a href={`/members/${payerMember.id}`} className="font-medium underline">
                          {payerMember.firstName} {payerMember.middleName ? `${payerMember.middleName} ` : ''}{payerMember.lastName}
                        </a>
                        {payerMember.hasCard && " has a card on file: use Start Auto-Pay on Sponsor's Card below."}
                      </span>
                    </div>
                  </div>
                )}

                <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                  {/* Payment Method */}
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">Payment Method</p>
                    {membership.autoPayEnabled && membership.paymentMethod ? (
                      <div>
                        <p className="font-medium">
                          {formatPaymentMethodLabel(membership.paymentMethod, { mask: '****' })}
                        </p>
                        {membership.paymentMethod.type === 'card' && membership.paymentMethod.expiryMonth && (
                          <p className="text-xs text-muted-foreground">
                            Expires {membership.paymentMethod.expiryMonth}/{membership.paymentMethod.expiryYear}
                          </p>
                        )}
                      </div>
                    ) : membership.stripeCustomerId ? (
                      <div>
                        <p className="font-medium">Stripe</p>
                        <p className="text-xs text-muted-foreground">Awaiting checkout completion</p>
                      </div>
                    ) : (
                      <div>
                        <p className="font-medium">Manual Payments</p>
                      </div>
                    )}
                  </div>

                  {/* Billing Frequency & Amount */}
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">Frequency & Amount</p>
                    <div>
                      <p className="font-medium">{getBillingLabel(membership.billingFrequency)} - {formatCurrency(duesAmount)}</p>
                    </div>
                  </div>

                  {/* Billing Day */}
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">Billing Day</p>
                    <p className="font-medium">{membership.billingAnniversaryDay ? `${membership.billingAnniversaryDay}${getOrdinalSuffix(membership.billingAnniversaryDay)} of month` : "Set on first payment"}</p>
                  </div>

                  {/* Next Payment Due */}
                  <div className="space-y-2">
                    <p className="text-sm text-muted-foreground">Next Payment Due</p>
                    {membership.subscriptionStatus === 'paused' ? (
                      <p className="font-medium text-amber-700">Paused</p>
                    ) : (
                      <p className="font-medium">{formatDate(membership.nextPaymentDue)}</p>
                    )}
                  </div>

                  {/* Subscription Status (for recurring payments) */}
                  {membership.autoPayEnabled && (
                    <div className="space-y-2">
                      <p className="text-sm text-muted-foreground">Subscription</p>
                      <div className="flex items-center gap-2">
                        {membership.subscriptionStatus === 'active' && (
                          <>
                            <div className="h-2 w-2 rounded-full bg-green-500" />
                            <span className="font-medium text-green-700">Active</span>
                          </>
                        )}
                        {membership.subscriptionStatus === 'trialing' && (
                          <>
                            <div className="h-2 w-2 rounded-full bg-blue-500" />
                            <span className="font-medium text-blue-700">Scheduled</span>
                          </>
                        )}
                        {membership.subscriptionStatus === 'paused' && (
                          <>
                            <div className="h-2 w-2 rounded-full bg-amber-500" />
                            <span className="font-medium text-amber-700">Paused</span>
                          </>
                        )}
                        {membership.subscriptionStatus === 'past_due' && (
                          <>
                            <div className="h-2 w-2 rounded-full bg-red-500" />
                            <span className="font-medium text-red-700">Past Due</span>
                          </>
                        )}
                        {membership.subscriptionStatus === 'canceled' && (
                          <>
                            <div className="h-2 w-2 rounded-full bg-gray-500" />
                            <span className="font-medium text-gray-700">Canceled</span>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Actions */}
                <div className="flex flex-wrap gap-3 mt-6 pt-6 border-t">
                  {membership.autoPayEnabled ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleSendPortalLink}
                        disabled={isSendingPortalLink}
                      >
                        {isSendingPortalLink ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Sending...
                          </>
                        ) : (
                          <>
                            <Send className="h-4 w-4 mr-2" />
                            Send Portal Link
                          </>
                        )}
                      </Button>
                      {owedMonths > 0 && (
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => setPastDuesPrompt("collect")}
                          disabled={isCollectingPastDues}
                          title="Charge the card on file for months owed from before auto-pay started. You can waive some or all."
                        >
                          {isCollectingPastDues ? (
                            <>
                              <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                              Collecting...
                            </>
                          ) : (
                            <>
                              <DollarSign className="h-4 w-4 mr-2" />
                              Collect Past Dues ({owedMonths} {owedMonths === 1 ? "mo" : "mos"})
                            </>
                          )}
                        </Button>
                      )}
                      {membership.subscriptionStatus === 'active' ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleSubscriptionAction("pause")}
                          disabled={isManagingSubscription}
                        >
                          {isManagingSubscription ? (
                            <>
                              <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                              Pausing...
                            </>
                          ) : (
                            <>
                              <Pause className="h-4 w-4 mr-2" />
                              Pause Subscription
                            </>
                          )}
                        </Button>
                      ) : membership.subscriptionStatus === 'paused' ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleSubscriptionAction("resume")}
                          disabled={isManagingSubscription}
                        >
                          {isManagingSubscription ? (
                            <>
                              <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                              Resuming...
                            </>
                          ) : (
                            <>
                              <Play className="h-4 w-4 mr-2" />
                              Resume Subscription
                            </>
                          )}
                        </Button>
                      ) : null}
                      {membership.payerMemberId && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={handleRemovePayer}
                          disabled={isRemovingPayer}
                        >
                          {isRemovingPayer ? (
                            <>
                              <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                              Removing...
                            </>
                          ) : (
                            <>
                              <UserMinus className="h-4 w-4 mr-2" />
                              Remove Payer
                            </>
                          )}
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleSwitchToManual}
                        disabled={isSwitchingToManual}
                      >
                        {isSwitchingToManual ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Switching...
                          </>
                        ) : (
                          <>
                            <DollarSign className="h-4 w-4 mr-2" />
                            Switch to Manual
                          </>
                        )}
                      </Button>
                    </>
                  ) : membership.stripeCustomerId && (membership.paymentMethod || membership.stripeSubscriptionId) ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => startLinkAction("resend")}
                        disabled={isResendingPaymentLink}
                      >
                        {isResendingPaymentLink ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Sending...
                          </>
                        ) : (
                          <>
                            <Send className="h-4 w-4 mr-2" />
                            Resend Payment Link
                          </>
                        )}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleSwitchToManual}
                        disabled={isSwitchingToManual}
                      >
                        {isSwitchingToManual ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Switching...
                          </>
                        ) : (
                          <>
                            <DollarSign className="h-4 w-4 mr-2" />
                            Switch to Manual
                          </>
                        )}
                      </Button>
                    </>
                  ) : membership.payerMemberId && !membership.autoPayEnabled ? (
                    <>
                      {payerMember?.hasCard &&
                        (confirmSponsorAutoPay ? (
                          <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2">
                            <span className="text-sm text-amber-900">
                              {membership.nextPaymentDue && new Date(membership.nextPaymentDue).getTime() > Date.now() + 2 * 86_400_000
                                ? `${payerMember.firstName}'s card will be charged on ${formatDate(membership.nextPaymentDue)} and each period after.`
                                : `${payerMember.firstName}'s card will be charged one period of dues now.`}
                            </span>
                            <Button size="sm" onClick={handleStartSponsorAutoPay} disabled={isStartingSponsorAutoPay}>
                              {isStartingSponsorAutoPay ? (
                                <>
                                  <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                                  Starting...
                                </>
                              ) : (
                                "Confirm"
                              )}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setConfirmSponsorAutoPay(false)}
                              disabled={isStartingSponsorAutoPay}
                            >
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <Button variant="default" size="sm" onClick={() => setConfirmSponsorAutoPay(true)}>
                            <CreditCard className="h-4 w-4 mr-2" />
                            Start Auto-Pay on Sponsor&apos;s Card
                          </Button>
                        ))}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => startLinkAction("resend")}
                        disabled={isResendingPaymentLink}
                      >
                        {isResendingPaymentLink ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Sending...
                          </>
                        ) : (
                          <>
                            <Send className="h-4 w-4 mr-2" />
                            Resend Payment Link to Payer
                          </>
                        )}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleRemovePayer}
                        disabled={isRemovingPayer}
                      >
                        {isRemovingPayer ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Removing...
                          </>
                        ) : (
                          <>
                            <UserMinus className="h-4 w-4 mr-2" />
                            Remove Payer
                          </>
                        )}
                      </Button>
                    </>
                  ) : (
                    <>
                      {membership.status === "pending" && !membership.stripeCustomerId && !onboardingInvite ? (
                        <Button
                          variant="default"
                          size="sm"
                          onClick={handleStartOnboarding}
                          disabled={isStartingOnboarding || !memberData.email}
                        >
                          {isStartingOnboarding ? (
                            <>
                              <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                              Starting...
                            </>
                          ) : (
                            <>
                              <Send className="h-4 w-4 mr-2" />
                              Start Onboarding
                            </>
                          )}
                        </Button>
                      ) : (
                        <div>
                          <Button
                            variant="default"
                            size="sm"
                            onClick={() => startLinkAction("setup")}
                            disabled={isSettingUpAutopay || !memberData.email}
                          >
                            {isSettingUpAutopay ? (
                              <>
                                <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                                Setting up...
                              </>
                            ) : (
                              <>
                                <CreditCard className="h-4 w-4 mr-2" />
                                Set Up Auto-Pay
                              </>
                            )}
                          </Button>
                          {!memberData.email && (
                            <p className="text-xs text-amber-600 mt-1">
                              No email — use Copy Setup Link and enter the card yourself.
                            </p>
                          )}
                        </div>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => startLinkAction("copy")}
                        disabled={isCopyingSetupLink}
                        title="Copy a card-setup link. Open it yourself to enter the member's card, or share it with them. Works without an email."
                      >
                        {isCopyingSetupLink ? (
                          <>
                            <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                            Creating...
                          </>
                        ) : (
                          <>
                            <Link2 className="h-4 w-4 mr-2" />
                            Copy Setup Link
                          </>
                        )}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setAssignPayerOpen(true)}
                      >
                        <UserPlus className="h-4 w-4 mr-2" />
                        Assign Payer
                      </Button>
                    </>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setChangeFrequencyOpen(true)}
                  >
                    <Calendar className="h-4 w-4 mr-2" />
                    Change Frequency
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPaidThroughOpen(true)}
                  >
                    <Calendar className="h-4 w-4 mr-2" />
                    Set Paid Through
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setChangePlanOpen(true)}
                  >
                    Change Plan
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Sponsored Members */}
          {sponsoredMembers.length > 0 && (
            <Card className="mb-6">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Users className="h-5 w-5" />
                  Sponsored Members ({sponsoredMembers.length})
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-3">
                  {sponsoredMembers.map((item) => (
                    <div key={item.membershipId} className="flex items-center justify-between p-3 rounded-lg border">
                      <div className="min-w-0">
                        <a href={`/members/${item.memberId}`} className="text-blue-600 hover:underline font-medium">
                          {item.firstName} {item.middleName ? `${item.middleName} ` : ""}{item.lastName}
                        </a>
                        <div className="flex items-center gap-2 mt-1">
                          {item.payerRelationship && (
                            <>
                              <span className="text-xs text-muted-foreground">
                                {PAYER_RELATIONSHIP_LABELS[item.payerRelationship as PayerRelationship] ?? item.payerRelationship}
                              </span>
                              <span className="text-xs text-muted-foreground">&middot;</span>
                            </>
                          )}
                          <span className="text-xs text-muted-foreground">{item.planName}</span>
                          <span className="text-xs text-muted-foreground">&middot;</span>
                          <span className="text-xs text-muted-foreground capitalize">{item.billingFrequency}</span>
                          <span className="text-xs text-muted-foreground">&middot;</span>
                          <span className="text-xs text-muted-foreground">{item.paidMonths} months paid</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {item.nextPaymentDue && (
                          <span className="text-xs text-muted-foreground">
                            Due {formatDate(item.nextPaymentDue)}
                          </span>
                        )}
                        <Badge variant={getStatusVariant(item.status as Parameters<typeof getStatusVariant>[0])}>
                          {formatStatus(item.status as Parameters<typeof formatStatus>[0])}
                        </Badge>
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Payment History */}
          <Card className="mb-6">
            <CardHeader>
              <CardTitle>Payment History</CardTitle>
            </CardHeader>
            <CardContent>
              {paymentsTotal === 0 ? (
                <p className="text-center text-muted-foreground py-8">No payments yet</p>
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Date</TableHead>
                          <TableHead>Type</TableHead>
                          <TableHead>Method</TableHead>
                          <TableHead className="text-right">Amount</TableHead>
                          <TableHead>Status</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {paginatedPayments.map((payment) => (
                          <TableRow
                            key={payment.id}
                            className="cursor-pointer hover:bg-muted/50"
                            onClick={() => handleViewPayment(payment)}
                          >
                            <TableCell>{formatDate(payment.paidAt || payment.createdAt)}</TableCell>
                            <TableCell>{getPaymentTypeBadge(payment.type)}</TableCell>
                            <TableCell>{getPaymentMethodBadge(payment.method, payment.stripePaymentMethodType)}</TableCell>
                            <TableCell className="text-right font-medium">
                              {formatCurrency(payment.totalCharged || payment.amount)}
                            </TableCell>
                            <TableCell>
                              <Badge
                                variant={
                                  payment.status === "completed"
                                    ? "success"
                                    : payment.status === "pending"
                                    ? "warning"
                                    : payment.status === "processing"
                                    ? "info"
                                    : payment.status === "failed"
                                    ? "error"
                                    : payment.status === "refunded"
                                    ? "refunded"
                                    : "inactive"
                                }
                              >
                                {payment.status === "processing" ? "Processing" : payment.status}
                              </Badge>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  {paymentsTotal > PAGE_SIZE && (
                    <div className="flex items-center justify-between pt-4">
                      <p className="text-sm text-muted-foreground">
                        {paymentsPage * PAGE_SIZE + 1}-{Math.min((paymentsPage + 1) * PAGE_SIZE, paymentsTotal)} of {paymentsTotal}
                      </p>
                      <div className="flex gap-1">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setPaymentsPage(p => p - 1)}
                          disabled={paymentsPage === 0}
                        >
                          <ChevronLeft className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setPaymentsPage(p => p + 1)}
                          disabled={(paymentsPage + 1) * PAGE_SIZE >= paymentsTotal}
                        >
                          <ChevronRight className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </CardContent>
          </Card>

          {/* Sponsor Payment History - combined view across all sponsored members */}
          {sponsoredMembers.length > 0 && (
            <Card className="mb-6">
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <DollarSign className="h-5 w-5" />
                  Sponsor Payment History
                </CardTitle>
                <p className="text-sm text-muted-foreground mt-1">
                  All payments across this member and their {sponsoredMembers.length} sponsored member{sponsoredMembers.length > 1 ? "s" : ""}
                </p>
              </CardHeader>
              <CardContent>
                {sponsoredPaymentsTotal === 0 ? (
                  <p className="text-center text-muted-foreground py-8">No payments yet across sponsored members</p>
                ) : (
                  <>
                    <div className="overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Date</TableHead>
                            <TableHead>For</TableHead>
                            <TableHead>Type</TableHead>
                            <TableHead>Method</TableHead>
                            <TableHead className="text-right">Amount</TableHead>
                            <TableHead>Status</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {paginatedSponsoredPayments.map((payment) => (
                            <TableRow
                              key={payment.id}
                              className="cursor-pointer hover:bg-muted/50"
                              onClick={() => handleViewPayment(payment)}
                            >
                              <TableCell>{formatDate(payment.paidAt || payment.createdAt)}</TableCell>
                              <TableCell>
                                <a
                                  href={`/members/${payment.forMemberId}`}
                                  className="text-blue-600 hover:underline text-sm"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  {payment.forMemberId === memberData.id
                                    ? "Self"
                                    : payment.forMemberName}
                                </a>
                              </TableCell>
                              <TableCell>{getPaymentTypeBadge(payment.type)}</TableCell>
                              <TableCell>{getPaymentMethodBadge(payment.method, payment.stripePaymentMethodType)}</TableCell>
                              <TableCell className="text-right font-medium">
                                {formatCurrency(payment.totalCharged || payment.amount)}
                              </TableCell>
                              <TableCell>
                                <Badge
                                  variant={
                                    payment.status === "completed"
                                      ? "success"
                                      : payment.status === "pending"
                                      ? "warning"
                                      : payment.status === "processing"
                                      ? "info"
                                      : payment.status === "failed"
                                      ? "error"
                                      : payment.status === "refunded"
                                      ? "refunded"
                                      : "inactive"
                                  }
                                >
                                  {payment.status === "processing" ? "Processing" : payment.status}
                                </Badge>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                    {sponsoredPaymentsTotal > PAGE_SIZE && (
                      <div className="flex items-center justify-between pt-4">
                        <p className="text-sm text-muted-foreground">
                          {sponsoredPaymentsPage * PAGE_SIZE + 1}-{Math.min((sponsoredPaymentsPage + 1) * PAGE_SIZE, sponsoredPaymentsTotal)} of {sponsoredPaymentsTotal}
                        </p>
                        <div className="flex gap-1">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setSponsoredPaymentsPage(p => p - 1)}
                            disabled={sponsoredPaymentsPage === 0}
                          >
                            <ChevronLeft className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setSponsoredPaymentsPage(p => p + 1)}
                            disabled={(sponsoredPaymentsPage + 1) * PAGE_SIZE >= sponsoredPaymentsTotal}
                          >
                            <ChevronRight className="h-4 w-4" />
                          </Button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </CardContent>
            </Card>
          )}

          {/* Email History */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle>Email History</CardTitle>
              {emailsTotal > 3 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setEmailsDialogOpen(true)}
                >
                  View all ({emailsTotal})
                </Button>
              )}
            </CardHeader>
            <CardContent>
              {emailsTotal === 0 ? (
                <p className="text-center text-muted-foreground py-8">No emails sent yet</p>
              ) : (
                <div className="space-y-3">
                  {recentEmails.map((email) => (
                    <div
                      key={email.id}
                      className="flex items-center justify-between gap-3 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors"
                      onClick={() => handleViewEmail(email)}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {getEmailStatusIcon(email.status)}
                        <div className="min-w-0">
                          <p className="text-sm font-medium truncate">{email.subject}</p>
                          <p className="text-xs text-muted-foreground">
                            {getEmailTemplateTypeLabel(email.templateType)} &middot; {formatDate(email.sentAt || email.createdAt)}
                          </p>
                        </div>
                      </div>
                      <Badge variant={getEmailStatusVariant(email.status)} className="shrink-0">
                        {email.status}
                      </Badge>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Payment Details Sheet */}
      <PaymentDetailsSheet
        payment={selectedPayment}
        open={detailsSheetOpen}
        onOpenChange={setDetailsSheetOpen}
      />

      {/* Text member dialog */}
      <TextMemberDialog
        open={textDialogOpen}
        onOpenChange={setTextDialogOpen}
        memberId={memberData.id}
        memberName={`${memberData.firstName} ${memberData.lastName}`.trim()}
        phone={memberData.phone}
        smsOptedInAt={smsOptedInAt}
        smsOptedOutAt={memberData.smsOptedOutAt}
        onConsentRecorded={(at) => {
          setSmsOptedInAt(at);
          router.refresh();
        }}
      />

      {/* Collect Payment Dialog - Entry Point */}
      <CollectPaymentDialog
        member={memberData}
        plan={plan}
        open={collectPaymentOpen}
        onOpenChange={setCollectPaymentOpen}
        onSelectManual={() => setRecordPaymentOpen(true)}
        onSelectChargeCard={() => setChargeCardOpen(true)}
        payerMemberName={payerMember ? `${payerMember.firstName} ${payerMember.middleName ? `${payerMember.middleName} ` : ''}${payerMember.lastName}` : null}
      />

      {/* Record Onboarding Payment Dialog (enrollment fee + first dues) */}
      <RecordOnboardingPaymentDialog
        invite={onboardingInvite}
        open={onboardingPaymentOpen}
        onOpenChange={setOnboardingPaymentOpen}
        onPaymentRecorded={handlePaymentRecorded}
      />

      {/* Record Manual Payment Dialog */}
      <RecordMemberDuesDialog
        member={memberData}
        plan={plan}
        open={recordPaymentOpen}
        onOpenChange={setRecordPaymentOpen}
        onPaymentRecorded={handlePaymentRecorded}
        overrideActiveSubscription={!!memberData.membership?.payerMemberId}
      />

      {/* Charge Card Sheet */}
      <ChargeCardSheet
        member={memberData}
        plan={plan}
        open={chargeCardOpen}
        onOpenChange={setChargeCardOpen}
        onPaymentRecorded={handlePaymentRecorded}
        passFeesToMember={passFeesToMember}
        payerMemberName={payerMember ? `${payerMember.firstName} ${payerMember.middleName ? `${payerMember.middleName} ` : ''}${payerMember.lastName}` : null}
      />

      {/* Change Frequency Sheet */}
      <ChangeFrequencySheet
        member={memberData}
        plan={plan}
        open={changeFrequencyOpen}
        onOpenChange={setChangeFrequencyOpen}
        onFrequencyChanged={handlePaymentRecorded}
      />

      {/* Paid Through Dialog */}
      <PaidThroughDialog
        member={memberData}
        open={paidThroughOpen}
        onOpenChange={setPaidThroughOpen}
        onSaved={handlePaymentRecorded}
      />

      {/* Change Plan Dialog */}
      <ChangePlanDialog
        member={memberData}
        plans={plans}
        open={changePlanOpen}
        onOpenChange={setChangePlanOpen}
        onSaved={handlePaymentRecorded}
      />

      {/* Email Details Sheet */}
      <Sheet open={emailSheetOpen} onOpenChange={setEmailSheetOpen}>
        <SheetContent className="sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>Email Details</SheetTitle>
            <SheetDescription>
              {selectedEmail && formatDate(selectedEmail.sentAt || selectedEmail.createdAt)}
            </SheetDescription>
          </SheetHeader>

          {selectedEmail && (
            <div className="mt-6 space-y-6">
              {/* Status */}
              <div className="flex items-center gap-3">
                {getEmailStatusIcon(selectedEmail.status)}
                <Badge variant={getEmailStatusVariant(selectedEmail.status)} className="text-sm">
                  {selectedEmail.status}
                </Badge>
                <Badge variant="outline">
                  {getEmailTemplateTypeLabel(selectedEmail.templateType)}
                </Badge>
              </div>

              {/* Subject */}
              <div>
                <p className="text-sm text-muted-foreground mb-1">Subject</p>
                <p className="font-medium">{selectedEmail.subject}</p>
              </div>

              {/* Language */}
              <div>
                <p className="text-sm text-muted-foreground mb-1">Language</p>
                <Badge variant={selectedEmail.language === "fa" ? "info" : "inactive"}>
                  {selectedEmail.language === "fa" ? "Farsi" : "English"}
                </Badge>
              </div>

              {/* Preview */}
              <div>
                <p className="text-sm text-muted-foreground mb-1">Preview</p>
                <div
                  className="bg-muted/50 rounded-lg p-4 text-sm whitespace-pre-wrap"
                  dir={selectedEmail.language === "fa" ? "rtl" : "ltr"}
                >
                  {selectedEmail.bodyPreview}
                </div>
              </div>

              {/* Failure Reason */}
              {selectedEmail.failureReason && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-4">
                  <p className="text-sm font-medium text-red-800">Failure Reason</p>
                  <p className="text-sm text-red-600">{selectedEmail.failureReason}</p>
                </div>
              )}

              {/* Technical Details */}
              <div className="text-xs text-muted-foreground space-y-1">
                <p>Email ID: {selectedEmail.id}</p>
                {selectedEmail.resendId && <p>Resend ID: {selectedEmail.resendId}</p>}
                <p>Created: {formatDate(selectedEmail.createdAt)}</p>
                {selectedEmail.sentAt && <p>Sent: {formatDate(selectedEmail.sentAt)}</p>}
                {selectedEmail.deliveredAt && <p>Delivered: {formatDate(selectedEmail.deliveredAt)}</p>}
              </div>

              {/* Actions */}
              <div className="flex gap-3">
                <Button variant="outline" className="flex-1" disabled>
                  <Send className="h-4 w-4 mr-2" />
                  Resend
                </Button>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* All Emails Dialog */}
      <Dialog open={emailsDialogOpen} onOpenChange={setEmailsDialogOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>All Emails ({emailsTotal})</DialogTitle>
            <DialogDescription>
              Complete email history for this member.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto space-y-2 pr-1">
            {memberEmails.map((email) => (
              <div
                key={email.id}
                className="flex items-center justify-between gap-3 p-3 rounded-lg border cursor-pointer hover:bg-muted/50 transition-colors"
                onClick={() => {
                  setEmailsDialogOpen(false);
                  handleViewEmail(email);
                }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  {getEmailStatusIcon(email.status)}
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{email.subject}</p>
                    <p className="text-xs text-muted-foreground">
                      {getEmailTemplateTypeLabel(email.templateType)} &middot; {formatDate(email.sentAt || email.createdAt)}
                    </p>
                  </div>
                </div>
                <Badge variant={getEmailStatusVariant(email.status)} className="shrink-0">
                  {email.status}
                </Badge>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* Covered Members Dialog */}
      <Dialog open={householdDialogOpen} onOpenChange={setHouseholdDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit Covered Members</DialogTitle>
            <DialogDescription>
              Update spouse and children covered under this membership.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="householdSpouseName">Spouse Name</Label>
              <Input
                id="householdSpouseName"
                value={householdForm.spouseName}
                onChange={(e) => setHouseholdForm({ ...householdForm, spouseName: e.target.value })}
                placeholder="Enter spouse name if applicable"
              />
            </div>

            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <Label>Children</Label>
                <Button type="button" variant="outline" size="sm" onClick={addHouseholdChild}>
                  <Plus className="h-4 w-4 mr-2" />
                  Add Child
                </Button>
              </div>
              {householdForm.children.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-3 border rounded-lg border-dashed">
                  No children added.
                </p>
              ) : (
                <div className="space-y-3">
                  {householdForm.children.map((child) => (
                    <div key={child.id} className="flex gap-3 items-end">
                      <div className="flex-1 space-y-1">
                        <Label className="text-xs">Name</Label>
                        <Input
                          value={child.name}
                          onChange={(e) => updateHouseholdChild(child.id, "name", e.target.value)}
                          placeholder="Child name"
                        />
                      </div>
                      <div className="flex-1 space-y-1">
                        <Label className="text-xs">Date of Birth</Label>
                        <Input
                          type="date"
                          value={child.dateOfBirth}
                          onChange={(e) => updateHouseholdChild(child.id, "dateOfBirth", e.target.value)}
                        />
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => removeHouseholdChild(child.id)}
                      >
                        <Trash2 className="h-4 w-4 text-red-500" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setHouseholdDialogOpen(false)} disabled={isSavingHousehold}>
              Cancel
            </Button>
            <Button onClick={handleSaveHousehold} disabled={isSavingHousehold}>
              {isSavingHousehold ? (
                <>
                  <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                  Saving...
                </>
              ) : (
                "Save"
              )}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Agreement Dialog */}
      <Dialog open={agreementDialogOpen} onOpenChange={setAgreementDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText className="h-5 w-5" />
              Membership Agreement
            </DialogTitle>
            <DialogDescription>
              {membership?.agreementSignedAt
                ? `Signed by ${memberData.firstName} ${memberData.middleName ? `${memberData.middleName} ` : ''}${memberData.lastName}`
                : "Agreement details"}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-6">
            {/* Agreement preview */}
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">Agreement document</p>
              {agreementUrl ? (
                <div className="border rounded-lg overflow-hidden bg-white">
                  <iframe
                    src={`${agreementUrl}#view=FitH`}
                    className="w-full h-[500px]"
                    title="Agreement PDF"
                  />
                </div>
              ) : (
                <div className="p-4 bg-muted rounded-lg text-sm text-muted-foreground">
                  No agreement document available yet.
                </div>
              )}
            </div>

            {/* Agreement Details */}
            <div className="grid grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-muted-foreground">Agreement ID</p>
                <p className="font-mono text-sm">{initialAgreement?.id || "—"}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Template Version</p>
                <p className="font-medium">{initialAgreement?.templateVersion || "—"}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Status</p>
                <Badge variant={initialAgreement?.signedAt ? "success" : "info"}>
                  {initialAgreement?.signedAt ? "Signed" : "Pending"}
                </Badge>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Signed At</p>
                <p className="font-medium">
                  {initialAgreement?.signedAt ? formatDate(initialAgreement.signedAt) : "—"}
                </p>
              </div>
            </div>

            {/* Audit Trail */}
            {initialAgreement?.ipAddress && (
              <div className="border-t pt-4">
                <div className="flex items-center gap-2 mb-3">
                  <Shield className="h-4 w-4 text-muted-foreground" />
                  <p className="text-sm font-medium">Audit Trail</p>
                </div>
                <div className="text-xs text-muted-foreground space-y-1 bg-muted/50 rounded-lg p-3">
                  <p>IP Address: {initialAgreement.ipAddress}</p>
                  <p>User Agent: {initialAgreement.userAgent || "—"}</p>
                  <p>Consent checkbox: {initialAgreement.consentChecked ? "Yes" : "No"}</p>
                </div>
              </div>
            )}

            {/* Actions */}
            <div className="flex gap-3">
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => {
                  if (agreementUrl) {
                    window.open(agreementUrl, "_blank");
                  } else {
                    toast.info("No agreement to download yet");
                  }
                }}
              >
                <Download className="h-4 w-4 mr-2" />
                Download PDF
              </Button>
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => toast.info("Send copy to member - coming soon")}
              >
                <Send className="h-4 w-4 mr-2" />
                Email Copy
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      {/* Past dues prompt before a card-setup link goes out */}
      {membership && (
        <PastDuesDialog
          open={pastDuesPrompt !== null}
          onOpenChange={(open) => {
            if (!open) setPastDuesPrompt(null);
          }}
          owedMonths={owedMonths}
          nextPaymentDue={membership.nextPaymentDue}
          monthlyCharge={monthlyDuesCharge}
          confirmLabel={
            pastDuesPrompt === "collect" ? "Charge Card" : pastDuesPrompt === "copy" ? "Copy Link" : "Send Link"
          }
          mode={pastDuesPrompt === "collect" ? "charge" : "link"}
          isSubmitting={isResendingPaymentLink || isSettingUpAutopay || isCopyingSetupLink || isCollectingPastDues}
          onConfirm={(months) => {
            if (pastDuesPrompt) void runLinkAction(pastDuesPrompt, months);
          }}
        />
      )}
      {/* Assign Payer Dialog */}
      {membership && (
        <AssignPayerDialog
          open={assignPayerOpen}
          onOpenChange={setAssignPayerOpen}
          membershipId={membership.id}
          currentMemberId={memberData.id}
          organizationId={membership.organizationId}
          onPayerAssigned={() => {
            setAssignPayerOpen(false);
            router.refresh();
          }}
        />
      )}
    </>
  );
}
