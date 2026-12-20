/**
 * What a member may submit when they ask to sponsor someone.
 *
 * Pure rules, shared by the portal form (live errors) and the server action
 * (the check that actually gates saving), so they must agree and must never let
 * a bad value through. Nothing is mocked.
 */

import { describe, it, expect } from "vitest";
import {
  checkSponsorRequest,
  dateOfBirthError,
  isSamePerson,
  sponsorBlocker,
  MAX_NOTE_LENGTH,
  MAX_PENDING_SPONSOR_REQUESTS,
  SPONSOR_RELATIONSHIP_LABELS,
  type SponsorRequestForm,
} from "../request-rules";
import { PAYER_RELATIONSHIPS } from "@/lib/billing/platform-fee";

const TODAY = "2026-12-20";
const PLAN_ID = "3f2b8c1e-5a4d-4b6f-9c3e-1a2b3c4d5e6f";

function form(overrides: Partial<SponsorRequestForm> = {}): SponsorRequestForm {
  return {
    firstName: "Zaynab",
    middleName: "",
    lastName: "Quill",
    dateOfBirth: "2015-03-09",
    relationship: "child",
    phone: "(555) 123-4567",
    planId: PLAN_ID,
    billingFrequency: "annual",
    email: "",
    note: "",
    ...overrides,
  };
}

function ok(overrides: Partial<SponsorRequestForm> = {}) {
  const result = checkSponsorRequest(form(overrides), TODAY);
  if (!result.ok) throw new Error(`expected ok, got errors: ${JSON.stringify(result.errors)}`);
  return result.value;
}

function errorsOf(overrides: Partial<SponsorRequestForm> = {}) {
  const result = checkSponsorRequest(form(overrides), TODAY);
  if (result.ok) throw new Error("expected errors but the request passed");
  return result.errors;
}

// ===========================================================================
// checkSponsorRequest
// ===========================================================================
describe("checkSponsorRequest: a complete request", () => {
  it("passes and returns the tidied values", () => {
    expect(checkSponsorRequest(form(), TODAY)).toEqual({
      ok: true,
      value: {
        firstName: "Zaynab",
        middleName: null,
        lastName: "Quill",
        dateOfBirth: "2015-03-09",
        relationship: "child",
        phone: "+15551234567",
        planId: PLAN_ID,
        billingFrequency: "annual",
        email: null,
        note: null,
      },
    });
  });

  it("keeps every optional field when given", () => {
    const value = ok({ middleName: "Rose", email: "zaynab@example.test", note: "Was a member before." });

    expect(value.middleName).toBe("Rose");
    expect(value.email).toBe("zaynab@example.test");
    expect(value.note).toBe("Was a member before.");
  });
});

describe("checkSponsorRequest: names", () => {
  it("collapses inner whitespace and trims", () => {
    const value = ok({ firstName: "  Mary   Ann ", middleName: " Rose   Lee ", lastName: "\t Quill \n Smith " });

    expect(value.firstName).toBe("Mary Ann");
    expect(value.middleName).toBe("Rose Lee");
    expect(value.lastName).toBe("Quill Smith");
  });

  it("requires a first and a last name", () => {
    const errors = errorsOf({ firstName: "", lastName: "" });

    expect(errors.firstName).toBeTruthy();
    expect(errors.lastName).toBeTruthy();
  });

  it("treats a name of only spaces as missing", () => {
    expect(errorsOf({ firstName: "   \t " }).firstName).toBeTruthy();
    expect(errorsOf({ lastName: "   " }).lastName).toBeTruthy();
  });

  it("makes a blank middle name null, and never an error", () => {
    expect(ok({ middleName: "   " }).middleName).toBeNull();
    expect(ok({ middleName: undefined }).middleName).toBeNull();
  });

  it("rejects a name over 80 characters but accepts exactly 80", () => {
    expect(ok({ firstName: "a".repeat(80) }).firstName).toHaveLength(80);
    expect(errorsOf({ firstName: "a".repeat(81) }).firstName).toBeTruthy();
    expect(errorsOf({ middleName: "a".repeat(81) }).middleName).toBeTruthy();
    expect(errorsOf({ lastName: "a".repeat(81) }).lastName).toBeTruthy();
  });

  it("measures the length after collapsing whitespace", () => {
    // 60 letters + a run of 40 spaces + 19 letters is 119 raw characters but 80 once the run collapses to one space.
    const padded = `${"a".repeat(60)}${" ".repeat(40)}${"b".repeat(19)}`;
    expect(ok({ firstName: padded }).firstName).toHaveLength(80);
  });

  it("does not crash when a name is not a string", () => {
    const errors = errorsOf({ firstName: undefined as unknown as string, lastName: null as unknown as string });

    expect(errors.firstName).toBeTruthy();
    expect(errors.lastName).toBeTruthy();
  });
});

describe("checkSponsorRequest: relationship", () => {
  it.each(PAYER_RELATIONSHIPS)("accepts %s", (relationship) => {
    expect(ok({ relationship }).relationship).toBe(relationship);
  });

  it.each([["empty", ""], ["unknown", "cousin"], ["wrong case", "Child"], ["a word that merely contains one", "children"]])(
    "rejects %s",
    (_label, relationship) => {
      expect(errorsOf({ relationship }).relationship).toBeTruthy();
    }
  );

  it("has a label for every relationship the form can offer", () => {
    for (const r of PAYER_RELATIONSHIPS) expect(SPONSOR_RELATIONSHIP_LABELS[r]).toEqual(expect.any(String));
  });
});

describe("checkSponsorRequest: phone", () => {
  it.each([
    ["(555) 123-4567", "+15551234567"],
    ["555-123-4567", "+15551234567"],
    ["555.123.4567", "+15551234567"],
    ["5551234567", "+15551234567"],
    ["+1 555 123 4567", "+15551234567"],
    ["1-555-123-4567", "+15551234567"],
    ["  555 123 4567  ", "+15551234567"],
  ])("normalises %s to %s", (phone, expected) => {
    expect(ok({ phone }).phone).toBe(expected);
  });

  it.each([
    ["empty", ""],
    ["too short", "555-1234"],
    ["nine digits", "555123456"],
    ["twelve digits", "155512345678"],
    ["letters", "call me"],
    ["an 11-digit number that does not start with 1", "25551234567"],
  ])("rejects %s", (_label, phone) => {
    expect(errorsOf({ phone }).phone).toBeTruthy();
  });
});

describe("checkSponsorRequest: plan and billing frequency", () => {
  it.each(["monthly", "biannual", "annual"] as const)("accepts %s", (billingFrequency) => {
    expect(ok({ billingFrequency }).billingFrequency).toBe(billingFrequency);
  });

  it.each([["empty", ""], ["quarterly", "quarterly"], ["wrong case", "Monthly"], ["weekly", "weekly"]])(
    "rejects a frequency that is %s",
    (_label, billingFrequency) => {
      expect(errorsOf({ billingFrequency }).billingFrequency).toBeTruthy();
    }
  );

  it("accepts a plan id in any letter case", () => {
    expect(ok({ planId: PLAN_ID.toUpperCase() }).planId).toBe(PLAN_ID.toUpperCase());
  });

  it.each([
    ["empty", ""],
    ["not a uuid", "plan_1"],
    ["a uuid with a stray character", `${PLAN_ID}x`],
    ["a uuid missing a group", "3f2b8c1e-5a4d-4b6f-9c3e"],
    ["a sql-ish string", "' or 1=1 --"],
  ])("rejects a plan id that is %s", (_label, planId) => {
    expect(errorsOf({ planId }).planId).toBeTruthy();
  });
});

describe("checkSponsorRequest: email", () => {
  it("lowercases", () => {
    expect(ok({ email: "Zaynab.Q@Example.TEST" }).email).toBe("zaynab.q@example.test");
  });

  it("trims", () => {
    expect(ok({ email: "  a@example.test  " }).email).toBe("a@example.test");
  });

  it.each([["empty", ""], ["spaces", "   "], ["missing", undefined]])("turns a %s email into null", (_label, email) => {
    expect(ok({ email }).email).toBeNull();
  });

  it.each([
    ["no at sign", "zaynab.example.test"],
    ["no domain", "zaynab@"],
    ["no local part", "@example.test"],
    ["no dot in the domain", "zaynab@example"],
    ["a one-letter top level", "zaynab@example.t"],
    ["two at signs", "a@b@example.test"],
    ["a space inside", "zay nab@example.test"],
  ])("rejects a malformed address: %s", (_label, email) => {
    expect(errorsOf({ email }).email).toBeTruthy();
  });

  it("rejects an address over 254 characters", () => {
    const long = `${"a".repeat(250)}@example.test`;
    expect(errorsOf({ email: long }).email).toBeTruthy();
  });
});

describe("checkSponsorRequest: note", () => {
  it("trims", () => {
    expect(ok({ note: "  hello  " }).note).toBe("hello");
  });

  it.each([["empty", ""], ["spaces and newlines", " \n\t "], ["missing", undefined]])("turns a %s note into null", (_label, note) => {
    expect(ok({ note }).note).toBeNull();
  });

  it("accepts exactly the maximum and rejects one more", () => {
    expect(ok({ note: "n".repeat(MAX_NOTE_LENGTH) }).note).toHaveLength(MAX_NOTE_LENGTH);
    expect(errorsOf({ note: "n".repeat(MAX_NOTE_LENGTH + 1) }).note).toBeTruthy();
  });

  it("is 500 characters", () => {
    expect(MAX_NOTE_LENGTH).toBe(500);
  });

  it("does not count the trimmed whitespace against the limit", () => {
    expect(ok({ note: `  ${"n".repeat(MAX_NOTE_LENGTH)}  ` }).note).toHaveLength(MAX_NOTE_LENGTH);
  });

  it("keeps line breaks inside the note", () => {
    expect(ok({ note: "line one\nline two" }).note).toBe("line one\nline two");
  });
});

describe("checkSponsorRequest: date of birth through the form", () => {
  it("rejects a missing date", () => {
    expect(errorsOf({ dateOfBirth: "" }).dateOfBirth).toBeTruthy();
  });

  it("rejects a date that does not exist (2027-02-30 style)", () => {
    expect(errorsOf({ dateOfBirth: "2015-02-30" }).dateOfBirth).toBeTruthy();
  });

  it("rejects a future date", () => {
    expect(errorsOf({ dateOfBirth: "2026-12-21" }).dateOfBirth).toBeTruthy();
  });

  it("trims the date before checking it", () => {
    expect(ok({ dateOfBirth: " 2015-03-09 " }).dateOfBirth).toBe("2015-03-09");
  });
});

describe("checkSponsorRequest: errors come back together", () => {
  it("reports every bad field at once, keyed by field", () => {
    const errors = errorsOf({
      firstName: "",
      lastName: "",
      dateOfBirth: "not a date",
      relationship: "",
      phone: "12",
      planId: "",
      billingFrequency: "",
      email: "nope",
      note: "n".repeat(501),
    });

    expect(Object.keys(errors).sort()).toEqual(
      ["billingFrequency", "dateOfBirth", "email", "firstName", "lastName", "note", "phone", "planId", "relationship"].sort()
    );
  });

  it("reports only the bad field when one thing is wrong", () => {
    expect(Object.keys(errorsOf({ phone: "12" }))).toEqual(["phone"]);
  });

  it("returns no value when anything is wrong", () => {
    const result = checkSponsorRequest(form({ phone: "12" }), TODAY);

    expect(result.ok).toBe(false);
    expect("value" in result).toBe(false);
  });

  it("does not crash on a completely empty form", () => {
    const result = checkSponsorRequest({} as SponsorRequestForm, TODAY);

    expect(result.ok).toBe(false);
  });

  it("never lets a field outside the form into the result", () => {
    const sneaky = { ...form(), sponsorMemberId: "someone_else", status: "approved" } as unknown as SponsorRequestForm;
    const result = checkSponsorRequest(sneaky, TODAY);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.keys(result.value).sort()).toEqual(
        ["billingFrequency", "dateOfBirth", "email", "firstName", "lastName", "middleName", "note", "phone", "planId", "relationship"].sort()
      );
    }
  });
});

// ===========================================================================
// dateOfBirthError
// ===========================================================================
describe("dateOfBirthError", () => {
  it("accepts an ordinary date", () => {
    expect(dateOfBirthError("1990-06-15", TODAY)).toBeNull();
  });

  it("accepts today (born today)", () => {
    expect(dateOfBirthError(TODAY, TODAY)).toBeNull();
  });

  it("rejects tomorrow and anything later", () => {
    expect(dateOfBirthError("2026-12-21", TODAY)).toBeTruthy();
    expect(dateOfBirthError("2027-01-01", TODAY)).toBeTruthy();
    expect(dateOfBirthError("2999-01-01", TODAY)).toBeTruthy();
  });

  it("compares against the 'today' it is given, not the clock", () => {
    expect(dateOfBirthError("2020-05-05", "2020-05-04")).toBeTruthy();
    expect(dateOfBirthError("2020-05-05", "2020-05-05")).toBeNull();
  });

  it("accepts a leap day in a leap year and rejects one in a common year", () => {
    expect(dateOfBirthError("2024-02-29", TODAY)).toBeNull();
    expect(dateOfBirthError("2025-02-29", TODAY)).toBeTruthy();
    expect(dateOfBirthError("1900-02-29", TODAY)).toBeTruthy(); // 1900 was not a leap year
  });

  it.each([
    ["2027-02-30", "February 30th"],
    ["2026-02-31", "February 31st"],
    ["2026-04-31", "April 31st"],
    ["2026-13-01", "month 13"],
    ["2026-00-10", "month 0"],
    ["2026-05-00", "day 0"],
    ["2026-05-32", "day 32"],
  ])("rejects %s (%s)", (value) => {
    expect(dateOfBirthError(value, TODAY)).toBeTruthy();
  });

  it.each([
    ["empty", ""],
    ["words", "yesterday"],
    ["US order", "03/09/2015"],
    ["no leading zeros", "2015-3-9"],
    ["a timestamp", "2015-03-09T00:00:00Z"],
    ["two-digit year", "15-03-09"],
    ["trailing text", "2015-03-09 "],
  ])("rejects a malformed value: %s", (_label, value) => {
    expect(dateOfBirthError(value, TODAY)).toBeTruthy();
  });

  it("rejects a year more than 120 back and accepts one 119 back", () => {
    expect(dateOfBirthError("1905-12-31", TODAY)).toBeTruthy();
    expect(dateOfBirthError("1800-01-01", TODAY)).toBeTruthy();
    expect(dateOfBirthError("1907-01-01", TODAY)).toBeNull();
  });

  it("accepts a birthday exactly 120 years ago", () => {
    expect(dateOfBirthError("1906-12-20", TODAY)).toBeNull();
  });

  // LOW-SEVERITY NIT in request-rules.ts:82. The 120-year limit is checked by calendar year only
  // (`year < thisYear - 120`), so a birth date up to a year past the limit still passes: today is
  // 2026-12-20, and 1906-01-01 is 120 years 11 months back, yet it is accepted.
  it("rejects a birth date even one day more than 120 years back", () => {
    expect(dateOfBirthError("1906-12-19", TODAY)).toBeTruthy();
  });

  it("gives a different message for each kind of problem", () => {
    const messages = new Set([
      dateOfBirthError("", TODAY),
      dateOfBirthError("2027-02-30", TODAY),
      dateOfBirthError("2999-01-01", TODAY),
      dateOfBirthError("1800-01-01", TODAY),
    ]);
    expect(messages.size).toBe(4);
  });
});

// ===========================================================================
// isSamePerson
// ===========================================================================
describe("isSamePerson", () => {
  const base = { firstName: "Amina", lastName: "Quill", dateOfBirth: "2015-03-09" };

  it("matches the same name and the same date of birth", () => {
    expect(isSamePerson(base, { ...base })).toBe(true);
  });

  it("ignores letter case", () => {
    expect(isSamePerson(base, { ...base, firstName: "AMINA", lastName: "quill" })).toBe(true);
  });

  it("ignores extra and surrounding whitespace", () => {
    expect(isSamePerson(base, { ...base, firstName: "  amina  " })).toBe(true);
    expect(isSamePerson({ ...base, firstName: "Mary Ann" }, { ...base, firstName: "  mary    ann " })).toBe(true);
  });

  it("does not treat a space inside a name as no space", () => {
    expect(isSamePerson(base, { ...base, lastName: "Qu ill" })).toBe(false);
  });

  it("is false when either name differs", () => {
    expect(isSamePerson(base, { ...base, firstName: "Amira" })).toBe(false);
    expect(isSamePerson(base, { ...base, lastName: "Quillan" })).toBe(false);
  });

  it("does not swap first and last", () => {
    expect(isSamePerson(base, { ...base, firstName: "Quill", lastName: "Amina" })).toBe(false);
  });

  it("is false when both have a date of birth and the dates differ", () => {
    expect(isSamePerson(base, { ...base, dateOfBirth: "2015-03-10" })).toBe(false);
  });

  it("lets the name alone decide when either date of birth is missing", () => {
    expect(isSamePerson({ ...base, dateOfBirth: null }, base)).toBe(true);
    expect(isSamePerson(base, { ...base, dateOfBirth: null })).toBe(true);
    expect(isSamePerson({ ...base, dateOfBirth: undefined }, base)).toBe(true);
    expect(isSamePerson({ ...base, dateOfBirth: "" }, base)).toBe(true);
    expect(isSamePerson({ firstName: "Amina", lastName: "Quill" }, { firstName: "Amina", lastName: "Quill" })).toBe(true);
  });

  it("still needs the names to match when the dates are missing", () => {
    expect(isSamePerson({ ...base, dateOfBirth: null }, { ...base, dateOfBirth: null, lastName: "Other" })).toBe(false);
  });

  it("compares only the date part of a timestamp", () => {
    expect(isSamePerson(base, { ...base, dateOfBirth: "2015-03-09T00:00:00.000Z" })).toBe(true);
    expect(isSamePerson(base, { ...base, dateOfBirth: "2015-03-10T00:00:00.000Z" })).toBe(false);
  });

  it("is symmetric", () => {
    const a = { firstName: "Amina", lastName: "Quill", dateOfBirth: null };
    const b = { firstName: "AMINA", lastName: "Quill", dateOfBirth: "2015-03-09" };
    expect(isSamePerson(a, b)).toBe(isSamePerson(b, a));
  });
});

// ===========================================================================
// sponsorBlocker
// ===========================================================================
describe("sponsorBlocker", () => {
  it("blocks a member with no membership", () => {
    expect(sponsorBlocker(null)).toEqual(expect.any(String));
    expect(sponsorBlocker(null)).toBeTruthy();
  });

  it("blocks a cancelled membership", () => {
    expect(sponsorBlocker({ status: "cancelled", payerMemberId: null })).toMatch(/cancelled/i);
  });

  it("blocks a membership that is itself paid by someone else", () => {
    expect(sponsorBlocker({ status: "current", payerMemberId: "payer_1" })).toMatch(/paid by someone else/i);
  });

  it("blocks a cancelled membership with a payer (cancelled is reported first)", () => {
    expect(sponsorBlocker({ status: "cancelled", payerMemberId: "payer_1" })).toMatch(/cancelled/i);
  });

  it.each(["current", "pending", "lapsed", "suspended"])("lets a %s membership with no payer sponsor", (status) => {
    expect(sponsorBlocker({ status, payerMemberId: null })).toBeNull();
  });

  it("gives three different reasons", () => {
    const reasons = new Set([
      sponsorBlocker(null),
      sponsorBlocker({ status: "cancelled", payerMemberId: null }),
      sponsorBlocker({ status: "current", payerMemberId: "p" }),
    ]);
    expect(reasons.size).toBe(3);
  });
});

describe("limits", () => {
  it("a member can have 10 requests waiting", () => {
    expect(MAX_PENDING_SPONSOR_REQUESTS).toBe(10);
  });
});
