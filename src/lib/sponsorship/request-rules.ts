/**
 * What a member may submit when they ask to sponsor someone.
 *
 * Pure and client-safe (no database, no server-only imports): the portal form
 * shows these same errors as the member types, and the server action runs the
 * same function again before anything is saved, so the two cannot disagree.
 */

import { PAYER_RELATIONSHIPS, type PayerRelationship } from "@/lib/billing/platform-fee";
import { isValidPhoneNumber, normalizePhoneNumber } from "@/lib/utils/phone";
import type { BillingFrequency } from "@/lib/types";

/** A member can have this many requests waiting on the masjid at once. */
export const MAX_PENDING_SPONSOR_REQUESTS = 10;
export const MAX_NOTE_LENGTH = 500;
const MAX_NAME_LENGTH = 80;
const BILLING_FREQUENCIES: readonly BillingFrequency[] = ["monthly", "biannual", "annual"];

/** How the form words each relationship: who this person is to the sponsor. */
export const SPONSOR_RELATIONSHIP_LABELS: Record<PayerRelationship, string> = {
  child: "My child",
  parent: "My parent",
  spouse: "My spouse",
  sibling: "My brother or sister",
  other: "Another relative or a friend",
};

/** Raw form values: everything is a string because that is what a form gives. */
export interface SponsorRequestForm {
  firstName: string;
  middleName?: string;
  lastName: string;
  /** "YYYY-MM-DD" */
  dateOfBirth: string;
  relationship: string;
  phone: string;
  planId: string;
  billingFrequency: string;
  email?: string;
  note?: string;
}

export interface SponsorRequest {
  firstName: string;
  middleName: string | null;
  lastName: string;
  dateOfBirth: string;
  relationship: PayerRelationship;
  /** E.164 */
  phone: string;
  planId: string;
  billingFrequency: BillingFrequency;
  /** Lowercased, or null when left blank. */
  email: string | null;
  note: string | null;
}

export type SponsorRequestField = keyof SponsorRequestForm;
export type SponsorRequestErrors = Partial<Record<SponsorRequestField, string>>;

export type SponsorRequestCheck =
  | { ok: true; value: SponsorRequest }
  | { ok: false; errors: SponsorRequestErrors };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** A real calendar date, not in the future and not more than 120 years back. */
export function dateOfBirthError(value: string, today: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return "Enter their date of birth.";
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return "That date does not exist.";
  }
  if (value > today) return "Date of birth cannot be in the future.";
  const oldest = `${String(Number(today.slice(0, 4)) - 120).padStart(4, "0")}${today.slice(4)}`;
  if (value < oldest) return "Check the year of birth.";
  return null;
}

/**
 * Check and tidy a sponsor request.
 * @param today "YYYY-MM-DD" in the organization's timezone (the browser's date is close enough for the form).
 */
export function checkSponsorRequest(form: SponsorRequestForm, today: string): SponsorRequestCheck {
  const errors: SponsorRequestErrors = {};

  const firstName = cleanText(form.firstName);
  const middleName = cleanText(form.middleName);
  const lastName = cleanText(form.lastName);
  if (!firstName) errors.firstName = "Enter their first name.";
  else if (firstName.length > MAX_NAME_LENGTH) errors.firstName = "That name is too long.";
  if (middleName.length > MAX_NAME_LENGTH) errors.middleName = "That name is too long.";
  if (!lastName) errors.lastName = "Enter their last name.";
  else if (lastName.length > MAX_NAME_LENGTH) errors.lastName = "That name is too long.";

  const dateOfBirth = cleanText(form.dateOfBirth);
  const dobError = dateOfBirthError(dateOfBirth, today);
  if (dobError) errors.dateOfBirth = dobError;

  const relationship = cleanText(form.relationship);
  if (!(PAYER_RELATIONSHIPS as readonly string[]).includes(relationship)) {
    errors.relationship = "Choose how they are related to you.";
  }

  const phoneRaw = cleanText(form.phone);
  const phone = isValidPhoneNumber(phoneRaw) ? normalizePhoneNumber(phoneRaw) : "";
  if (!phone) errors.phone = "Enter a 10-digit phone number.";

  const planId = cleanText(form.planId);
  if (!UUID_RE.test(planId)) errors.planId = "Choose a plan.";

  const billingFrequency = cleanText(form.billingFrequency);
  if (!(BILLING_FREQUENCIES as readonly string[]).includes(billingFrequency)) {
    errors.billingFrequency = "Choose how often to pay.";
  }

  const emailRaw = cleanText(form.email).toLowerCase();
  if (emailRaw && (!EMAIL_RE.test(emailRaw) || emailRaw.length > 254)) {
    errors.email = "That email address does not look right. Leave it blank if they do not use email.";
  }

  const note = typeof form.note === "string" ? form.note.trim() : "";
  if (note.length > MAX_NOTE_LENGTH) errors.note = `Keep the note under ${MAX_NOTE_LENGTH} characters.`;

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      firstName,
      middleName: middleName || null,
      lastName,
      dateOfBirth,
      relationship: relationship as PayerRelationship,
      phone,
      planId,
      billingFrequency: billingFrequency as BillingFrequency,
      email: emailRaw || null,
      note: note || null,
    },
  };
}

/** Same person twice? Compared loosely so "  amina  KHAN" matches "Amina Khan". */
export function isSamePerson(
  a: { firstName: string; lastName: string; dateOfBirth?: string | null },
  b: { firstName: string; lastName: string; dateOfBirth?: string | null }
): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (norm(a.firstName) !== norm(b.firstName) || norm(a.lastName) !== norm(b.lastName)) return false;
  // With both birth dates known they must match; with one missing, the name decides.
  if (a.dateOfBirth && b.dateOfBirth) return a.dateOfBirth.slice(0, 10) === b.dateOfBirth.slice(0, 10);
  return true;
}

/** Why a member cannot sponsor anyone right now, or null when they can. */
export function sponsorBlocker(sponsorMembership: {
  status: string;
  payerMemberId: string | null;
} | null): string | null {
  if (!sponsorMembership) return "Your membership could not be found. Please contact the masjid.";
  if (sponsorMembership.status === "cancelled") {
    return "Your membership is cancelled, so you cannot sponsor anyone. Please contact the masjid.";
  }
  // The payer route refuses a payer who is paid for by someone else.
  if (sponsorMembership.payerMemberId) {
    return "Your own membership is paid by someone else, so you cannot sponsor another member.";
  }
  return null;
}
