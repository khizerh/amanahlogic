/**
 * The member portal's side of sponsorship (src/lib/sponsorship/portal.ts).
 *
 * These run for a logged-in MEMBER, not an admin, against the service-role client, so
 * the filters in every query are the security boundary. The Supabase client here is an
 * in-memory fake (fake-supabase.ts) that really applies eq/neq/is/ilike filters: a query
 * that forgot the organization or the sponsor id returns the wrong rows and the test
 * fails, instead of passing against a canned answer.
 *
 * Pinned here:
 *  - submitting a request only writes a pending row: no member, no charge, nothing at Stripe
 *  - the sponsor in the saved row is the session's member, never anything from the form
 *  - the plan must be one of this organization's ACTIVE plans with a price for the schedule
 *  - the limits (10 pending, no duplicate of a pending or existing sponsored person)
 *  - a sponsor can only get a payment link for a member they pay for, and every kind of
 *    "not yours" gets the same answer so memberships cannot be probed
 *
 * Real: request-rules, quoteSponsoredStart, calculateFees. Mocked: the DB services, the
 * setup-link builder, and the "today" clock.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeSupabase, type Row } from "./fake-supabase";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  membersGetById: vi.fn(),
  orgsGetById: vi.fn(),
  appsGetBySponsor: vi.fn(),
  appsCreate: vi.fn(),
  isStripeConfigured: vi.fn(),
  createAutopaySetupLink: vi.fn(),
  getToday: vi.fn(),
  createServiceRoleClient: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database/members", () => ({ MembersService: { getById: h.membersGetById } }));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: { getById: h.orgsGetById } }));
vi.mock("@/lib/database/returning-applications", () => ({
  ReturningApplicationsService: { getBySponsor: h.appsGetBySponsor, create: h.appsCreate },
}));
vi.mock("@/lib/supabase/server", () => ({ createServiceRoleClient: h.createServiceRoleClient }));
vi.mock("@/lib/stripe", async () => {
  const actual = await vi.importActual<typeof import("@/lib/stripe")>("@/lib/stripe");
  return { ...actual, isStripeConfigured: h.isStripeConfigured };
});
vi.mock("@/lib/billing/setup-link", () => ({
  createAutopaySetupLink: h.createAutopaySetupLink,
  SetupLinkError: class SetupLinkError extends Error {
    constructor(message: string, public status: number) {
      super(message);
    }
  },
}));
vi.mock("@/lib/billing/invoice-generator", () => ({ getTodayInOrgTimezone: h.getToday }));

import { loadSponsoredPage, loadSponsorForm, submitSponsorRequest, createSponsoredSetupUrl } from "../portal";
import { SetupLinkError } from "@/lib/billing/setup-link";
import { calculateFees } from "@/lib/stripe";
import type { SponsorRequestForm } from "../request-rules";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const ORG = "org_1";
const SPONSOR = "sponsor_1";
const PLAN_ID = "3f2b8c1e-5a4d-4b6f-9c3e-1a2b3c4d5e6f";
const OTHER_ORG_PLAN_ID = "aaaaaaaa-5a4d-4b6f-9c3e-1a2b3c4d5e6f";
const INACTIVE_PLAN_ID = "bbbbbbbb-5a4d-4b6f-9c3e-1a2b3c4d5e6f";
const TODAY = "2026-12-20";
const NOW = new Date("2026-12-20T20:00:00Z");
const CARD = { type: "card", brand: "visa", last4: "4242" };

function planRow(o: Row = {}): Row {
  return {
    id: PLAN_ID,
    organization_id: ORG,
    type: "family",
    name: "Family Plan",
    description: null,
    pricing: { monthly: 50, biannual: 290, annual: 550 },
    enrollment_fee: 100,
    is_active: true,
    ...o,
  };
}

function sponsorRow(o: Row = {}): Row {
  return {
    id: "ms_sponsor",
    member_id: SPONSOR,
    organization_id: ORG,
    status: "current",
    payer_member_id: null,
    billing_frequency: "annual",
    auto_pay_enabled: true,
    payment_method: CARD,
    stripe_customer_id: "cus_sponsor",
    ...o,
  };
}

function sponsoredRow(id: string, first: string, last: string, o: Row = {}): Row {
  return {
    id,
    member_id: `member_${id}`,
    organization_id: ORG,
    status: "current",
    payer_member_id: SPONSOR,
    billing_frequency: "annual",
    next_payment_due: "2027-01-01",
    paid_months: 6,
    auto_pay_enabled: true,
    stripe_subscription_id: `sub_${id}`,
    payer_relationship: "child",
    agreement_signed_at: "2026-12-01T00:00:00Z",
    payment_method: null,
    stripe_customer_id: null,
    member: { id: `member_${id}`, first_name: first, middle_name: null, last_name: last, user_id: "user_1", date_of_birth: "2015-03-09" },
    plan: { name: "Family Plan", pricing: { monthly: 50, biannual: 290, annual: 550 } },
    ...o,
  };
}

function db(o: { memberships?: Row[]; plans?: Row[]; errors?: Record<string, { message: string }> } = {}) {
  return fakeSupabase(
    {
      memberships: o.memberships ?? [sponsorRow()],
      plans: o.plans ?? [planRow(), planRow({ id: INACTIVE_PLAN_ID, is_active: false }), planRow({ id: OTHER_ORG_PLAN_ID, organization_id: "org_other" })],
    },
    { errors: o.errors }
  );
}

function form(o: Partial<SponsorRequestForm> = {}): SponsorRequestForm {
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
    ...o,
  };
}

const sponsorMember = (o: Row = {}) => ({
  id: SPONSOR,
  organizationId: ORG,
  firstName: "Sam",
  middleName: null,
  lastName: "Sponsor",
  phone: "+15559990000",
  preferredLanguage: "en",
  ...o,
});

const organization = (o: Row = {}) => ({
  id: ORG,
  name: "Test Masjid",
  timezone: "America/Los_Angeles",
  platformFees: { monthly: 2, biannual: 9, annual: 12 },
  platformFeeDiscounts: { child: 50 },
  passFeesToMember: false,
  ...o,
});

function pendingApp(first: string, last: string, o: Row = {}) {
  return { id: `app_${first}_${last}`, status: "pending", firstName: first, lastName: last, dateOfBirth: "2012-01-01", ...o };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);

  h.getToday.mockReturnValue(TODAY);
  h.membersGetById.mockResolvedValue(sponsorMember());
  h.orgsGetById.mockResolvedValue(organization());
  h.appsGetBySponsor.mockResolvedValue([]);
  h.appsCreate.mockResolvedValue({ id: "app_created" });
  h.isStripeConfigured.mockReturnValue(true);
  h.createAutopaySetupLink.mockResolvedValue({ url: "https://pay.example.test/s/1" });

  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ===========================================================================
// submitSponsorRequest
// ===========================================================================
describe("submitSponsorRequest: who may ask", () => {
  it("fails when the sponsor's member record cannot be found", async () => {
    h.membersGetById.mockResolvedValue(null);

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result).toMatchObject({ ok: false });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("fails when the member belongs to a different organization than the session", async () => {
    h.membersGetById.mockResolvedValue(sponsorMember({ organizationId: "org_other" }));

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result).toMatchObject({ ok: false });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("fails when the organization cannot be found", async () => {
    h.orgsGetById.mockResolvedValue(null);

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result).toMatchObject({ ok: false });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["has no membership row", [], /could not be found/i],
    ["has a cancelled membership", [sponsorRow({ status: "cancelled" })], /cancelled/i],
    ["is paid for by someone else", [sponsorRow({ payer_member_id: "payer_9" })], /paid by someone else/i],
  ])("returns the blocker, not a field error, when the sponsor %s", async (_label, memberships, pattern) => {
    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result).toMatchObject({ ok: false });
    expect((result as { error: string }).error).toMatch(pattern);
    expect((result as { fieldErrors?: unknown }).fieldErrors).toBeUndefined();
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("reports the blocker even when the form is also invalid", async () => {
    const result = await submitSponsorRequest(SPONSOR, ORG, form({ firstName: "" }), db({ memberships: [sponsorRow({ status: "cancelled" })] }).client);

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/i) });
    expect((result as { fieldErrors?: unknown }).fieldErrors).toBeUndefined();
  });

  it("ignores a membership row that belongs to another organization", async () => {
    const result = await submitSponsorRequest(
      SPONSOR,
      ORG,
      form(),
      db({ memberships: [sponsorRow({ organization_id: "org_other" })] }).client
    );

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/could not be found/i) });
  });
});

describe("submitSponsorRequest: the form", () => {
  it("returns every field error together, keyed by field, and saves nothing", async () => {
    const result = await submitSponsorRequest(SPONSOR, ORG, form({ firstName: "", phone: "12", relationship: "" }), db().client);

    expect(result.ok).toBe(false);
    const fieldErrors = (result as { fieldErrors: Record<string, string> }).fieldErrors;
    expect(Object.keys(fieldErrors).sort()).toEqual(["firstName", "phone", "relationship"]);
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("checks the date of birth against today in the organization's timezone", async () => {
    h.getToday.mockReturnValue("2026-12-20");

    const result = await submitSponsorRequest(SPONSOR, ORG, form({ dateOfBirth: "2026-12-21" }), db().client);

    expect(h.getToday).toHaveBeenCalledWith("America/Los_Angeles");
    expect(result).toMatchObject({ ok: false });
    expect((result as { fieldErrors: Record<string, string> }).fieldErrors.dateOfBirth).toBeTruthy();
  });

  it("falls back to Los Angeles time when the organization has no timezone", async () => {
    h.orgsGetById.mockResolvedValue(organization({ timezone: null }));

    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(h.getToday).toHaveBeenCalledWith("America/Los_Angeles");
  });
});

describe("submitSponsorRequest: the plan", () => {
  it.each([
    ["a plan id that exists nowhere", "cccccccc-5a4d-4b6f-9c3e-1a2b3c4d5e6f"],
    ["a plan of another organization", OTHER_ORG_PLAN_ID],
    ["an inactive plan", INACTIVE_PLAN_ID],
  ])("rejects %s with a planId error", async (_label, planId) => {
    const result = await submitSponsorRequest(SPONSOR, ORG, form({ planId }), db().client);

    expect(result).toMatchObject({ ok: false, fieldErrors: { planId: expect.any(String) } });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("rejects a frequency the plan has no price for, with a billingFrequency error", async () => {
    const client = db({ plans: [planRow({ pricing: { monthly: 50, biannual: 0, annual: 550 } })] }).client;

    const result = await submitSponsorRequest(SPONSOR, ORG, form({ billingFrequency: "biannual" }), client);

    expect(result).toMatchObject({ ok: false, fieldErrors: { billingFrequency: expect.any(String) } });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("rejects a frequency that is missing from the plan's pricing altogether", async () => {
    const client = db({ plans: [planRow({ pricing: { monthly: 50 } })] }).client;

    const result = await submitSponsorRequest(SPONSOR, ORG, form({ billingFrequency: "annual" }), client);

    expect(result).toMatchObject({ ok: false, fieldErrors: { billingFrequency: expect.any(String) } });
  });

  it("accepts a frequency the plan does price", async () => {
    const client = db({ plans: [planRow({ pricing: { monthly: 50, biannual: 0, annual: 550 } })] }).client;

    const result = await submitSponsorRequest(SPONSOR, ORG, form({ billingFrequency: "annual" }), client);

    expect(result.ok).toBe(true);
  });

  it("only asks the database for this organization's active plans", async () => {
    const fake = db();

    await submitSponsorRequest(SPONSOR, ORG, form(), fake.client);

    const planQuery = fake.queries.find((q) => q.table === "plans")!;
    expect(planQuery.calls).toContainEqual(["eq", ["organization_id", ORG]]);
    expect(planQuery.calls).toContainEqual(["eq", ["is_active", true]]);
  });

  it("throws, rather than pretending the plan is missing, when the plans query fails", async () => {
    const fake = db({ errors: { plans: { message: "query failed" } } });

    await expect(submitSponsorRequest(SPONSOR, ORG, form(), fake.client)).rejects.toMatchObject({ message: "query failed" });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });
});

describe("submitSponsorRequest: limits and duplicates", () => {
  it("allows nine pending requests but not ten", async () => {
    h.appsGetBySponsor.mockResolvedValue(Array.from({ length: 9 }, (_, i) => pendingApp("Kid", `Number${i}`)));
    expect((await submitSponsorRequest(SPONSOR, ORG, form(), db().client)).ok).toBe(true);

    h.appsCreate.mockClear();
    h.appsGetBySponsor.mockResolvedValue(Array.from({ length: 10 }, (_, i) => pendingApp("Kid", `Number${i}`)));
    const tenth = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(tenth).toMatchObject({ ok: false, error: expect.stringMatching(/10 requests/) });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("does not count approved or rejected requests toward the limit", async () => {
    h.appsGetBySponsor.mockResolvedValue([
      ...Array.from({ length: 9 }, (_, i) => pendingApp("Kid", `Number${i}`)),
      ...Array.from({ length: 5 }, (_, i) => pendingApp("Old", `Number${i}`, { status: i % 2 ? "approved" : "rejected" })),
    ]);

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result.ok).toBe(true);
  });

  it("refuses a second pending request for the same person (same name, same birth date)", async () => {
    h.appsGetBySponsor.mockResolvedValue([pendingApp("zaynab", "QUILL", { dateOfBirth: "2015-03-09" })]);

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/already have a request for Zaynab Quill/) });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("refuses the same name when the pending request has no birth date on it", async () => {
    h.appsGetBySponsor.mockResolvedValue([pendingApp("Zaynab", "Quill", { dateOfBirth: null })]);

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result.ok).toBe(false);
  });

  it("allows the same name with a different birth date (someone else)", async () => {
    h.appsGetBySponsor.mockResolvedValue([pendingApp("Zaynab", "Quill", { dateOfBirth: "1990-01-01" })]);

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result.ok).toBe(true);
  });

  it("a rejected or approved request for the same person does not block a new one", async () => {
    h.appsGetBySponsor.mockResolvedValue([
      pendingApp("Zaynab", "Quill", { status: "rejected" }),
      pendingApp("Zaynab", "Quill", { status: "approved" }),
    ]);

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(result.ok).toBe(true);
  });

  it("refuses someone the sponsor already pays for", async () => {
    const memberships = [sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill")];

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/already sponsor Zaynab Quill/) });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("does not count a cancelled sponsored membership as 'already sponsoring'", async () => {
    const memberships = [sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill", { status: "cancelled" })];

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result.ok).toBe(true);
  });

  it("ignores people another sponsor pays for", async () => {
    const memberships = [sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill", { payer_member_id: "someone_else" })];

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result.ok).toBe(true);
  });

  it("ignores a sponsored membership in another organization", async () => {
    const memberships = [sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill", { organization_id: "org_other" })];

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result.ok).toBe(true);
  });

  it("compares names loosely, so extra spaces and capitals cannot sneak a duplicate past", async () => {
    const memberships = [sponsorRow(), sponsoredRow("k1", "ZAYNAB", "quill")];

    const result = await submitSponsorRequest(SPONSOR, ORG, form({ firstName: "  Zaynab ", lastName: "Quill  " }), db({ memberships }).client);

    expect(result.ok).toBe(false);
  });

  it("allows a different person with the same last name", async () => {
    const memberships = [sponsorRow(), sponsoredRow("k1", "Ibrahim", "Quill")];

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result.ok).toBe(true);
  });

  it("a sponsored row whose member could not be read does not crash or block", async () => {
    const memberships = [sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill", { member: null })];

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result.ok).toBe(true);
  });

  it("reads the member as an array too, which PostgREST sometimes returns", async () => {
    const memberships = [
      sponsorRow(),
      sponsoredRow("k1", "Zaynab", "Quill", { member: [{ first_name: "Zaynab", last_name: "Quill", date_of_birth: "2015-03-09" }] }),
    ];

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), db({ memberships }).client);

    expect(result.ok).toBe(false);
  });
});

describe("submitSponsorRequest: success", () => {
  it("saves one sponsored request and nothing else", async () => {
    const fake = db();

    const result = await submitSponsorRequest(SPONSOR, ORG, form(), fake.client);

    expect(result).toEqual({ ok: true, requestId: "app_created", name: "Zaynab Quill" });
    expect(h.appsCreate).toHaveBeenCalledTimes(1);
  });

  it("saves it as a pending sponsored request for the right plan and schedule", async () => {
    const fake = db();

    await submitSponsorRequest(SPONSOR, ORG, form({ billingFrequency: "biannual" }), fake.client);

    const [input, client] = h.appsCreate.mock.calls[0];
    expect(client).toBe(fake.client);
    expect(input).toMatchObject({
      organizationId: ORG,
      kind: "sponsored",
      firstName: "Zaynab",
      middleName: null,
      lastName: "Quill",
      email: null,
      phone: "+15551234567",
      planId: PLAN_ID,
      billingFrequency: "biannual",
      payerRelationship: "child",
      dateOfBirth: "2015-03-09",
      paidMonths: 0,
      enrollmentFeeStatus: "unpaid",
      sponsorNote: null,
    });
  });

  it("makes the sponsor the member in the session, whatever the form says", async () => {
    const sneaky = { ...form(), sponsorMemberId: "someone_else", organizationId: "org_other", status: "approved", paidMonths: 99, enrollmentFeeStatus: "waived" };

    await submitSponsorRequest(SPONSOR, ORG, sneaky as unknown as SponsorRequestForm, db().client);

    const input = h.appsCreate.mock.calls[0][0];
    expect(input.sponsorMemberId).toBe(SPONSOR);
    expect(input.organizationId).toBe(ORG);
    expect(input.paidMonths).toBe(0);
    expect(input.enrollmentFeeStatus).toBe("unpaid");
    expect(input.status).toBeUndefined();
  });

  it("uses the sponsor as the emergency contact: they are the one the masjid will call", async () => {
    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(h.appsCreate.mock.calls[0][0].emergencyContact).toEqual({ name: "Sam Sponsor", phone: "+15559990000" });
  });

  it("includes the sponsor's middle name in that contact name", async () => {
    h.membersGetById.mockResolvedValue(sponsorMember({ middleName: "Ali" }));

    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(h.appsCreate.mock.calls[0][0].emergencyContact.name).toBe("Sam Ali Sponsor");
  });

  it("copes with a sponsor who has no phone", async () => {
    h.membersGetById.mockResolvedValue(sponsorMember({ phone: null }));

    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(h.appsCreate.mock.calls[0][0].emergencyContact.phone).toBe("");
  });

  it("takes the request's language from the sponsor, English by default", async () => {
    h.membersGetById.mockResolvedValue(sponsorMember({ preferredLanguage: "fa" }));
    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);
    expect(h.appsCreate.mock.calls[0][0].preferredLanguage).toBe("fa");

    h.membersGetById.mockResolvedValue(sponsorMember({ preferredLanguage: null }));
    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);
    expect(h.appsCreate.mock.calls[1][0].preferredLanguage).toBe("en");
  });

  it("saves the tidied email, middle name and note", async () => {
    await submitSponsorRequest(
      SPONSOR,
      ORG,
      form({ email: " Zaynab@Example.TEST ", middleName: "  Rose  ", note: "  Was a member before.  " }),
      db().client
    );

    expect(h.appsCreate.mock.calls[0][0]).toMatchObject({
      email: "zaynab@example.test",
      middleName: "Rose",
      sponsorNote: "Was a member before.",
    });
  });

  it("leaves the address blank, because the form does not ask", async () => {
    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);

    expect(h.appsCreate.mock.calls[0][0].address).toEqual({ street: "", city: "", state: "", zip: "" });
  });

  it("matches the plan id exactly as stored, so a re-cased id is not one of this organization's plans", async () => {
    const result = await submitSponsorRequest(SPONSOR, ORG, form({ planId: PLAN_ID.toUpperCase() }), db().client);

    expect(result).toMatchObject({ ok: false, fieldErrors: { planId: expect.any(String) } });
    expect(h.appsCreate).not.toHaveBeenCalled();
  });

  it("passes the database error up when saving fails", async () => {
    h.appsCreate.mockRejectedValue(new Error("insert failed"));

    await expect(submitSponsorRequest(SPONSOR, ORG, form(), db().client)).rejects.toThrow("insert failed");
  });
});

describe("submitSponsorRequest: touches nothing at Stripe", () => {
  it("never calls Stripe or the payment-link builder, on success or failure", async () => {
    await submitSponsorRequest(SPONSOR, ORG, form(), db().client);
    await submitSponsorRequest(SPONSOR, ORG, form({ firstName: "" }), db().client);

    expect(h.isStripeConfigured).not.toHaveBeenCalled();
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
  });

  it("creates no member and no membership: its only write is the request row", async () => {
    const fake = db();

    await submitSponsorRequest(SPONSOR, ORG, form(), fake.client);

    // Every table the client was asked for is read-only here: the fake has no insert/update/delete.
    expect(fake.queries.map((q) => q.table).sort()).toEqual(["memberships", "memberships", "plans"]);
    expect(h.appsCreate).toHaveBeenCalledTimes(1);
  });
});

// ===========================================================================
// createSponsoredSetupUrl
// ===========================================================================
describe("createSponsoredSetupUrl", () => {
  const KID_MEMBERSHIP = "ms_kid";
  const sponsored = (o: Row = {}) =>
    sponsoredRow("kid", "Zaynab", "Quill", {
      id: KID_MEMBERSHIP,
      member_id: "member_kid",
      auto_pay_enabled: false,
      stripe_subscription_id: null,
      ...o,
    });
  const urlFor = (rows: Row[], membershipId = KID_MEMBERSHIP) =>
    createSponsoredSetupUrl(SPONSOR, ORG, membershipId, db({ memberships: rows }).client);

  it("makes a link for a member this sponsor pays for", async () => {
    const result = await urlFor([sponsored()]);

    expect(result).toEqual({ ok: true, url: "https://pay.example.test/s/1" });
  });

  it("builds it for the sponsor as payer and the membership's member, not the other way round", async () => {
    const fake = db({ memberships: [sponsored()] });

    await createSponsoredSetupUrl(SPONSOR, ORG, KID_MEMBERSHIP, fake.client);

    expect(h.createAutopaySetupLink).toHaveBeenCalledTimes(1);
    expect(h.createAutopaySetupLink).toHaveBeenCalledWith({
      organizationId: ORG,
      membershipId: KID_MEMBERSHIP,
      memberId: "member_kid",
      payerMemberId: SPONSOR,
      client: fake.client,
    });
  });

  it("fails fast when payments are not configured", async () => {
    h.isStripeConfigured.mockReturnValue(false);

    const result = await urlFor([sponsored()]);

    expect(result).toEqual({ ok: false, error: "Payment system is not configured" });
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
  });

  describe("every kind of 'not yours' gets the same answer", () => {
    const NOT_FOUND = { ok: false, error: "Membership not found" };

    it("a membership that does not exist", async () => {
      expect(await urlFor([], "ms_nope")).toEqual(NOT_FOUND);
    });

    it("a membership paid for by someone else", async () => {
      expect(await urlFor([sponsored({ payer_member_id: "someone_else" })])).toEqual(NOT_FOUND);
    });

    it("a membership nobody pays for", async () => {
      expect(await urlFor([sponsored({ payer_member_id: null })])).toEqual(NOT_FOUND);
    });

    it("the caller's own membership, even if a bad row lists them as their own payer", async () => {
      expect(await urlFor([sponsored({ member_id: SPONSOR, payer_member_id: SPONSOR })])).toEqual(NOT_FOUND);
    });

    it("a membership in another organization", async () => {
      expect(await urlFor([sponsored({ organization_id: "org_other" })])).toEqual(NOT_FOUND);
    });

    it("never builds a link for any of them", async () => {
      await urlFor([sponsored({ payer_member_id: "someone_else" })]);
      await urlFor([sponsored({ member_id: SPONSOR })]);
      await urlFor([], "ms_nope");

      expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
    });
  });

  it("refuses a cancelled membership with its own message", async () => {
    const result = await urlFor([sponsored({ status: "cancelled" })]);

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/i) });
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
  });

  it("refuses when auto-pay is already on", async () => {
    const result = await urlFor([sponsored({ auto_pay_enabled: true, stripe_subscription_id: "sub_1" })]);

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/already on/i) });
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
  });

  it("still makes a link when auto-pay is flagged on but no subscription exists", async () => {
    const result = await urlFor([sponsored({ auto_pay_enabled: true, stripe_subscription_id: null })]);

    expect(result.ok).toBe(true);
  });

  it("passes on the message of a SetupLinkError", async () => {
    h.createAutopaySetupLink.mockRejectedValue(new SetupLinkError("Payer has no email address", 400));

    const result = await urlFor([sponsored()]);

    expect(result).toEqual({ ok: false, error: "Payer has no email address" });
  });

  it("hides the details of any other failure", async () => {
    h.createAutopaySetupLink.mockRejectedValue(new Error('relation "secret_table" does not exist'));

    const result = await urlFor([sponsored()]);

    expect(result).toEqual({ ok: false, error: "Failed to start payment setup" });
  });
});

// ===========================================================================
// loadSponsoredPage
// ===========================================================================
describe("loadSponsoredPage", () => {
  const load = (memberships: Row[]) => loadSponsoredPage(SPONSOR, ORG, db({ memberships }).client);

  it("returns null when the member cannot be found in this organization", async () => {
    h.membersGetById.mockResolvedValue(sponsorMember({ organizationId: "org_other" }));

    expect(await load([sponsorRow()])).toBeNull();
  });

  it("describes each member this sponsor pays for", async () => {
    const page = await load([sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill")]);

    expect(page!.members).toHaveLength(1);
    expect(page!.members[0]).toEqual({
      membershipId: "k1",
      name: "Zaynab Quill",
      firstName: "Zaynab",
      relationship: "child",
      planName: "Family Plan",
      billingFrequency: "annual",
      status: "current",
      paidMonths: 6,
      paidThrough: "2026-12-31",
      nextChargeOn: "2027-01-01",
      chargeCents: calculateFees(55000, 6, false).chargeAmountCents, // $550 + half of the $12 platform fee
      autoPayOn: true,
      needsPayment: false,
      needsSignature: false,
      managedByYou: false,
    });
  });

  it("gives the organization's name and timezone", async () => {
    const page = await load([sponsorRow()]);

    expect(page).toMatchObject({ organizationName: "Test Masjid", timezone: "America/Los_Angeles" });
  });

  it("only lists people this sponsor pays for, in this organization", async () => {
    const page = await load([
      sponsorRow(),
      sponsoredRow("mine", "Zaynab", "Quill"),
      sponsoredRow("theirs", "Other", "Person", { payer_member_id: "someone_else" }),
      sponsoredRow("elsewhere", "Far", "Away", { organization_id: "org_other" }),
    ]);

    expect(page!.members.map((m) => m.membershipId)).toEqual(["mine"]);
  });

  it("leaves out cancelled memberships", async () => {
    const page = await load([sponsorRow(), sponsoredRow("a", "Aya", "Quill"), sponsoredRow("b", "Bilal", "Quill", { status: "cancelled" })]);

    expect(page!.members.map((m) => m.membershipId)).toEqual(["a"]);
  });

  it("sorts by name", async () => {
    const page = await load([
      sponsorRow(),
      sponsoredRow("c", "Cyrus", "Quill"),
      sponsoredRow("a", "Aya", "Quill"),
      sponsoredRow("b", "Bilal", "Quill"),
    ]);

    expect(page!.members.map((m) => m.firstName)).toEqual(["Aya", "Bilal", "Cyrus"]);
  });

  it("flags a member whose auto-pay is not running as needing payment, with no next charge", async () => {
    const page = await load([sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill", { auto_pay_enabled: false, stripe_subscription_id: null })]);

    expect(page!.members[0]).toMatchObject({ autoPayOn: false, needsPayment: true, nextChargeOn: null, paidThrough: "2026-12-31" });
  });

  it("needs both the flag and a subscription to call auto-pay on", async () => {
    const page = await load([
      sponsorRow(),
      sponsoredRow("a", "Aya", "Quill", { auto_pay_enabled: true, stripe_subscription_id: null }),
      sponsoredRow("b", "Bilal", "Quill", { auto_pay_enabled: false, stripe_subscription_id: "sub_b" }),
    ]);

    expect(page!.members.map((m) => m.autoPayOn)).toEqual([false, false]);
  });

  it("shows no paid-through date when nothing has been paid", async () => {
    const page = await load([sponsorRow(), sponsoredRow("k1", "Zaynab", "Quill", { next_payment_due: null, paid_months: null })]);

    expect(page!.members[0]).toMatchObject({ paidThrough: null, paidMonths: 0 });
  });

  it("is paid through the day before the due date, across month and year ends", async () => {
    const page = await load([
      sponsorRow(),
      sponsoredRow("a", "Aya", "Quill", { next_payment_due: "2027-03-01" }),
      sponsoredRow("b", "Bilal", "Quill", { next_payment_due: "2028-03-01" }),
      sponsoredRow("c", "Cyrus", "Quill", { next_payment_due: "2027-01-01T00:00:00Z" }),
    ]);

    expect(page!.members.map((m) => m.paidThrough)).toEqual(["2027-02-28", "2028-02-29", "2026-12-31"]);
  });

  it("marks a member with no agreement signed yet, and one who logs in for themselves", async () => {
    const page = await load([
      sponsorRow(),
      sponsoredRow("a", "Aya", "Quill", { agreement_signed_at: null }),
      sponsoredRow("b", "Bilal", "Quill", { member: { id: "m", first_name: "Bilal", last_name: "Quill", user_id: null } }),
    ]);

    expect(page!.members[0]).toMatchObject({ needsSignature: true, managedByYou: false });
    expect(page!.members[1]).toMatchObject({ needsSignature: false, managedByYou: true });
  });

  it("prices each member at their own plan and relationship", async () => {
    const page = await load([
      sponsorRow(),
      sponsoredRow("a", "Aya", "Quill", { payer_relationship: "child", billing_frequency: "annual" }),
      sponsoredRow("b", "Bilal", "Quill", { payer_relationship: "spouse", billing_frequency: "monthly" }),
    ]);

    expect(page!.members[0].chargeCents).toBe(55000 + 600); // 50% off the $12 platform fee
    expect(page!.members[1].chargeCents).toBe(5000 + 200); // no discount for a spouse
  });

  it("copes with an unknown relationship, a missing plan and a missing member", async () => {
    const page = await load([sponsorRow(), sponsoredRow("a", "Aya", "Quill", { payer_relationship: "cousin", plan: null, member: null })]);

    expect(page!.members).toHaveLength(1);
    expect(page!.members[0]).toMatchObject({ relationship: null, planName: "Membership", managedByYou: true });
  });

  it("reads the member and plan as arrays too", async () => {
    const page = await load([
      sponsorRow(),
      sponsoredRow("a", "Aya", "Quill", {
        member: [{ id: "m", first_name: "Aya", last_name: "Quill", user_id: "u" }],
        plan: [{ name: "Family Plan", pricing: { monthly: 50, biannual: 290, annual: 550 } }],
      }),
    ]);

    expect(page!.members[0]).toMatchObject({ name: "Aya Quill", planName: "Family Plan" });
  });

  describe("the next charge", () => {
    it("is the earliest upcoming charge among members on auto-pay", async () => {
      const page = await load([
        sponsorRow(),
        sponsoredRow("a", "Aya", "Quill", { next_payment_due: "2027-06-01" }),
        sponsoredRow("b", "Bilal", "Quill", { next_payment_due: "2027-02-01", billing_frequency: "monthly" }),
        sponsoredRow("c", "Cyrus", "Quill", { next_payment_due: "2027-01-01", auto_pay_enabled: false, stripe_subscription_id: null }),
      ]);

      expect(page!.nextCharge).toEqual({ on: "2027-02-01", cents: 5000 + 100, name: "Bilal Quill" });
    });

    it("is null when no member is on auto-pay", async () => {
      const page = await load([sponsorRow(), sponsoredRow("a", "Aya", "Quill", { auto_pay_enabled: false, stripe_subscription_id: null })]);

      expect(page!.nextCharge).toBeNull();
    });

    it("is null when there is nobody", async () => {
      expect((await load([sponsorRow()]))!.nextCharge).toBeNull();
    });
  });

  describe("the sponsor's own standing", () => {
    it("reports no blocker for a normal sponsor", async () => {
      expect((await load([sponsorRow()]))!.blocker).toBeNull();
    });

    it.each([
      ["cancelled", sponsorRow({ status: "cancelled" })],
      ["paid by someone else", sponsorRow({ payer_member_id: "payer_9" })],
    ])("reports a blocker when the sponsor's own membership is %s, and still lists who they pay for", async (_label, own) => {
      const page = await load([own, sponsoredRow("a", "Aya", "Quill")]);

      expect(page!.blocker).toEqual(expect.any(String));
      expect(page!.members).toHaveLength(1);
    });
  });

  describe("requests", () => {
    const requestRow = (o: Record<string, unknown>) => ({
      id: "r1",
      firstName: "Zaynab",
      middleName: null,
      lastName: "Quill",
      payerRelationship: "child",
      plan: { name: "Family Plan" },
      status: "pending",
      createdAt: "2026-12-10T00:00:00Z",
      updatedAt: "2026-12-10T00:00:00Z",
      ...o,
    });

    it("lists pending requests", async () => {
      h.appsGetBySponsor.mockResolvedValue([requestRow({})]);

      const page = await load([sponsorRow()]);

      expect(page!.requests).toEqual([
        { id: "r1", name: "Zaynab Quill", relationship: "child", planName: "Family Plan", status: "pending", submittedAt: "2026-12-10T00:00:00Z" },
      ]);
    });

    it("lists a request that was not approved for 30 days, then drops it", async () => {
      h.appsGetBySponsor.mockResolvedValue([
        requestRow({ id: "recent", status: "rejected", updatedAt: "2026-12-01T00:00:00Z" }),
        requestRow({ id: "old", status: "rejected", updatedAt: "2026-10-01T00:00:00Z" }),
      ]);

      const page = await load([sponsorRow()]);

      expect(page!.requests.map((r) => r.id)).toEqual(["recent"]);
      expect(page!.requests[0].status).toBe("rejected");
    });

    it("does not list approved requests: the member is on the list above instead", async () => {
      h.appsGetBySponsor.mockResolvedValue([requestRow({ status: "approved" })]);

      expect((await load([sponsorRow()]))!.requests).toEqual([]);
    });

    it("names a person with a middle name in full, and copes with a missing plan", async () => {
      h.appsGetBySponsor.mockResolvedValue([requestRow({ middleName: "Rose", plan: null })]);

      const page = await load([sponsorRow()]);

      expect(page!.requests[0]).toMatchObject({ name: "Zaynab Rose Quill", planName: "Membership" });
    });
  });

  it("throws when the memberships query fails", async () => {
    const fake = db({ errors: { memberships: { message: "query failed" } } });
    // loadSponsor ignores the error on its own row query, so the first failure is the page query.
    await expect(loadSponsoredPage(SPONSOR, ORG, fake.client)).rejects.toMatchObject({ message: "query failed" });
  });
});

// ===========================================================================
// loadSponsorForm
// ===========================================================================
describe("loadSponsorForm", () => {
  const load = (o: Parameters<typeof db>[0] = {}) => loadSponsorForm(SPONSOR, ORG, db(o).client);

  it("returns null when the member cannot be found in this organization", async () => {
    h.membersGetById.mockResolvedValue(null);

    expect(await load()).toBeNull();
  });

  it("offers only this organization's active plans", async () => {
    const form = await load();

    expect(form!.plans.map((p) => p.id)).toEqual([PLAN_ID]);
  });

  it("prices every offered frequency for every relationship, platform-fee discount included", async () => {
    const form = await load();

    const plan = form!.plans[0];
    expect(Object.keys(plan.charge).sort()).toEqual(["annual", "biannual", "monthly"]);
    expect(plan.charge.annual).toEqual({
      child: 55000 + 600, // the organization takes 50% off the platform fee for a child
      parent: 55000 + 1200,
      spouse: 55000 + 1200,
      sibling: 55000 + 1200,
      other: 55000 + 1200,
    });
    expect(plan.charge.monthly!.child).toBe(5000 + 100);
  });

  it("grosses the charge up when the organization passes fees to members", async () => {
    h.orgsGetById.mockResolvedValue(organization({ passFeesToMember: true }));

    const form = await load();

    expect(form!.plans[0].charge.annual!.other).toBe(calculateFees(55000, 12, true).chargeAmountCents);
    expect(form!.plans[0].charge.annual!.child).toBe(calculateFees(55000, 6, true).chargeAmountCents);
  });

  it("leaves out a frequency the plan has no price for", async () => {
    const form = await load({ plans: [planRow({ pricing: { monthly: 50, biannual: 0, annual: 550 } })] });

    expect(Object.keys(form!.plans[0].charge).sort()).toEqual(["annual", "monthly"]);
  });

  it("leaves out a plan with no price at all", async () => {
    const form = await load({
      plans: [planRow({ pricing: { monthly: 0, biannual: 0, annual: 0 } }), planRow({ id: "dddddddd-5a4d-4b6f-9c3e-1a2b3c4d5e6f", name: "Real Plan" })],
    });

    expect(form!.plans.map((p) => p.name)).toEqual(["Real Plan"]);
  });

  it("shows the enrollment fee as the member would be charged it", async () => {
    expect((await load())!.plans[0].enrollmentFeeCents).toBe(10000);

    h.orgsGetById.mockResolvedValue(organization({ passFeesToMember: true }));
    expect((await load())!.plans[0].enrollmentFeeCents).toBe(calculateFees(10000, 0, true).chargeAmountCents);

    h.orgsGetById.mockResolvedValue(organization({ passFeesToMember: true, passFeesOnEnrollment: false }));
    expect((await load())!.plans[0].enrollmentFeeCents).toBe(10000);
  });

  it("shows 0 for a plan with no enrollment fee", async () => {
    const form = await load({ plans: [planRow({ enrollment_fee: 0 })] });

    expect(form!.plans[0].enrollmentFeeCents).toBe(0);
  });

  it("defaults to the sponsor's own schedule, and to annual when they have no membership", async () => {
    expect((await load({ memberships: [sponsorRow({ billing_frequency: "monthly" })] }))!.defaultFrequency).toBe("monthly");
    expect((await load({ memberships: [] }))!.defaultFrequency).toBe("annual");
  });

  it("shows the sponsor's card, or null when they have none", async () => {
    expect((await load())!.cardLabel).toBe("VISA ending 4242");
    expect((await load({ memberships: [sponsorRow({ auto_pay_enabled: false })] }))!.cardLabel).toBeNull();
    expect((await load({ memberships: [sponsorRow({ payment_method: null })] }))!.cardLabel).toBeNull();
  });

  it("gives today in the organization's timezone, the organization's name and the blocker", async () => {
    h.getToday.mockReturnValue("2026-12-20");

    const form = await load({ memberships: [sponsorRow({ status: "cancelled" })] });

    expect(h.getToday).toHaveBeenCalledWith("America/Los_Angeles");
    expect(form).toMatchObject({ today: "2026-12-20", organizationName: "Test Masjid" });
    expect(form!.blocker).toMatch(/cancelled/i);
  });

  it("counts only pending requests", async () => {
    h.appsGetBySponsor.mockResolvedValue([pendingApp("A", "One"), pendingApp("B", "Two"), pendingApp("C", "Three", { status: "rejected" }), pendingApp("D", "Four", { status: "approved" })]);

    expect((await load())!.pendingCount).toBe(2);
  });

  it("throws when the plans query fails", async () => {
    await expect(load({ errors: { plans: { message: "plans down" } } })).rejects.toMatchObject({ message: "plans down" });
  });
});
