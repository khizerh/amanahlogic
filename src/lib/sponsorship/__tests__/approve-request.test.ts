/**
 * approveSponsoredRequest / previewSponsoredApproval: an admin approves a request a
 * member made to sponsor someone.
 *
 * What these pin down (money and data code):
 *  - nothing is created unless every precondition holds
 *  - the member and membership are created, the sponsor is written onto the membership
 *    BEFORE any money moves, and the request is marked approved before billing starts
 *  - steps 1-2 are all-or-nothing; once the request is approved NOTHING is ever deleted
 *    (a member whose billing did not start is a state the admin can finish, deleting after
 *    Stripe was touched is how money gets lost)
 *  - the right route is taken: the sponsor's saved card, or a payment link to the sponsor
 *  - the email rule: an email nobody else uses gets a login; otherwise the sponsor signs
 *  - the preview shows what approval would do and creates nothing
 *
 * Real: approval-plan, quoteArrears, quoteSponsoredStart, planPaidThrough, calculateFees,
 * and a small in-memory Supabase (fake-supabase.ts) that applies the filters it is given.
 * Mocked: the DB services, Stripe's two network calls, startSponsoredAutoPay,
 * createAutopaySetupLink, signing links and every email sender.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeSupabase, type DbError, type Row } from "./fake-supabase";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  state: {
    memberRows: [] as Array<Record<string, unknown>>,
    lookupError: null as null | { message: string },
    clientThrows: false,
    inserts: [] as Array<{ table: string; row: Record<string, unknown> }>,
    invite: { token: "tok_invite", expires_at: "2027-01-01T00:00:00Z" } as Record<string, unknown>,
    inviteError: null as null | { message: string },
    lastCreatedMembership: null as null | Record<string, unknown>,
    fakes: [] as Array<{ queries: Array<{ table: string; calls: Array<[string, unknown[]]> }> }>,
  },
  isStripeConfigured: vi.fn(),
  getCustomerDefaultPaymentMethod: vi.fn(),
  getToday: vi.fn(),
  appsGetByIdWithPlan: vi.fn(),
  appsApprove: vi.fn(),
  membersGetById: vi.fn(),
  membersCreate: vi.fn(),
  membersDelete: vi.fn(),
  membershipsGetByMemberId: vi.fn(),
  membershipsCreate: vi.fn(),
  membershipsUpdate: vi.fn(),
  membershipsDelete: vi.fn(),
  orgsGetById: vi.fn(),
  invitesCreate: vi.fn(),
  createClient: vi.fn(),
  createServiceRoleClient: vi.fn(),
  startSponsoredAutoPay: vi.fn(),
  createAutopaySetupLink: vi.fn(),
  issueAgreementSigningLink: vi.fn(),
  sendAgreementEmail: vi.fn(),
  sendMemberInviteEmail: vi.fn(),
  sendPaymentSetupEmail: vi.fn(),
  sendSponsorshipApprovedEmail: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/database/members", () => ({
  MembersService: { getById: h.membersGetById, create: h.membersCreate, delete: h.membersDelete },
}));
vi.mock("@/lib/database/memberships", () => ({
  MembershipsService: {
    getByMemberId: h.membershipsGetByMemberId,
    create: h.membershipsCreate,
    update: h.membershipsUpdate,
    delete: h.membershipsDelete,
  },
}));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: { getById: h.orgsGetById } }));
vi.mock("@/lib/database/plans", () => ({ PlansService: {} }));
vi.mock("@/lib/database/onboarding-invites", () => ({ OnboardingInvitesService: { create: h.invitesCreate } }));
vi.mock("@/lib/database/returning-applications", () => ({
  ReturningApplicationsService: { getByIdWithPlan: h.appsGetByIdWithPlan, approve: h.appsApprove },
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: h.createClient,
  createServiceRoleClient: h.createServiceRoleClient,
  createClientForContext: vi.fn(),
}));
vi.mock("@/lib/stripe", async () => {
  const actual = await vi.importActual<typeof import("@/lib/stripe")>("@/lib/stripe");
  return {
    ...actual,
    isStripeConfigured: h.isStripeConfigured,
    getCustomerDefaultPaymentMethod: h.getCustomerDefaultPaymentMethod,
  };
});
vi.mock("@/lib/billing/sponsored-autopay", () => ({ startSponsoredAutoPay: h.startSponsoredAutoPay }));
vi.mock("@/lib/billing/setup-link", async () => {
  const actual = await vi.importActual<typeof import("@/lib/billing/setup-link")>("@/lib/billing/setup-link");
  return { ...actual, createAutopaySetupLink: h.createAutopaySetupLink };
});
vi.mock("@/lib/billing/invoice-generator", () => ({ getTodayInOrgTimezone: h.getToday }));
vi.mock("@/lib/signing/issue-link", () => ({ issueAgreementSigningLink: h.issueAgreementSigningLink }));
vi.mock("@/lib/email/send-agreement", () => ({ sendAgreementEmail: h.sendAgreementEmail }));
vi.mock("@/lib/email/send-member-invite", () => ({ sendMemberInviteEmail: h.sendMemberInviteEmail }));
vi.mock("@/lib/email", () => ({ sendPaymentSetupEmail: h.sendPaymentSetupEmail }));
vi.mock("@/lib/email/send-sponsorship-approved", () => ({ sendSponsorshipApprovedEmail: h.sendSponsorshipApprovedEmail }));

import {
  approveSponsoredRequest,
  previewSponsoredApproval,
  SponsoredApprovalError,
} from "../approve-request";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const ORG = "org_1";
const APP_ID = "app_1";
const ADMIN = "admin_user_1";
const SPONSOR_ID = "sponsor_1";
const NEW_MEMBER_ID = "member_new";
const NEW_MEMBERSHIP_ID = "ms_new";
const TODAY = "2026-12-20";
const NOW = new Date("2026-12-20T20:00:00Z");
const CARD = { type: "card", brand: "visa", last4: "4242" };

type Obj = Record<string, unknown>;

function application(o: Obj = {}) {
  return {
    id: APP_ID,
    organizationId: ORG,
    status: "pending",
    kind: "sponsored",
    firstName: "Zaynab",
    middleName: null,
    lastName: "Quill",
    email: null,
    phone: "+15551230000",
    address: { street: "", city: "", state: "", zip: "" },
    spouseName: null,
    children: [],
    emergencyContact: { name: "Sam Sponsor", phone: "+15559990000" },
    preferredLanguage: "en",
    planId: "plan_1",
    billingFrequency: "annual",
    paidMonths: 0,
    enrollmentFeeStatus: "waived",
    sponsorMemberId: SPONSOR_ID,
    payerRelationship: "child",
    dateOfBirth: "2015-03-09",
    sponsorNote: null,
    paidThrough: null,
    plan: {
      id: "plan_1",
      organizationId: ORG,
      name: "Family Plan",
      pricing: { monthly: 50, biannual: 290, annual: 550 },
      enrollmentFee: 100,
    },
    ...o,
  };
}

function sponsorMember(o: Obj = {}) {
  return {
    id: SPONSOR_ID,
    organizationId: ORG,
    firstName: "Sam",
    middleName: null,
    lastName: "Sponsor",
    email: "sam.sponsor@example.test",
    preferredLanguage: "en",
    ...o,
  };
}

function sponsorMembership(o: Obj = {}) {
  return {
    id: "ms_sponsor",
    organizationId: ORG,
    memberId: SPONSOR_ID,
    status: "current",
    payerMemberId: null,
    autoPayEnabled: true,
    paymentMethod: CARD,
    stripeCustomerId: "cus_sponsor",
    ...o,
  };
}

function org(o: Obj = {}) {
  return {
    id: ORG,
    name: "Test Masjid",
    timezone: "America/Los_Angeles",
    platformFees: { monthly: 2, biannual: 9, annual: 12 },
    platformFeeDiscounts: {},
    passFeesToMember: false,
    ...o,
  };
}

function link(o: Obj = {}) {
  return {
    url: "https://pay.example.test/setup/abc",
    setupIntentId: "seti_1",
    includesEnrollmentFee: false,
    enrollmentFeeChargeCents: 0,
    duesChargeCents: 56200,
    billingFrequency: "annual",
    nextPaymentDue: undefined,
    plan: { name: "Family Plan", enrollmentFee: 100 },
    arrears: { arrearsMonths: 0, chargeAmountCents: 0, periodLabel: "" },
    ...o,
  };
}

/** Seed the world with a sponsor who has a saved card and a pending request. */
function seed(o: { app?: Obj; sponsor?: Obj; sponsorMembership?: Obj | null; org?: Obj } = {}) {
  const app = application(o.app);
  h.appsGetByIdWithPlan.mockResolvedValue(app);
  h.orgsGetById.mockResolvedValue(org(o.org));
  const sponsor = sponsorMember(o.sponsor);
  h.membersGetById.mockImplementation(async (id: string) => (id === sponsor.id ? sponsor : null));
  h.membershipsGetByMemberId.mockResolvedValue(
    o.sponsorMembership === null ? null : sponsorMembership(o.sponsorMembership)
  );
  return { app, sponsor };
}

const run = () => approveSponsoredRequest({ organizationId: ORG, applicationId: APP_ID, reviewedBy: ADMIN });
const preview = (values?: Parameters<typeof previewSponsoredApproval>[0]["values"]) =>
  previewSponsoredApproval({ organizationId: ORG, applicationId: APP_ID, values });

async function failureOf(promise: Promise<unknown>): Promise<SponsoredApprovalError> {
  const error = await promise.then(
    () => {
      throw new Error("expected a failure but it succeeded");
    },
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(SponsoredApprovalError);
  return error as SponsoredApprovalError;
}

/** After a refusal: nothing was created, charged, linked or sent. */
function expectNothingHappened() {
  for (const fn of [
    h.membersCreate,
    h.membershipsCreate,
    h.membershipsUpdate,
    h.membersDelete,
    h.membershipsDelete,
    h.appsApprove,
    h.startSponsoredAutoPay,
    h.createAutopaySetupLink,
    h.invitesCreate,
    h.issueAgreementSigningLink,
    h.sendAgreementEmail,
    h.sendMemberInviteEmail,
    h.sendPaymentSetupEmail,
    h.sendSponsorshipApprovedEmail,
    h.createServiceRoleClient,
  ]) {
    expect(fn).not.toHaveBeenCalled();
  }
}

/** Every query the code ran against the fake members table, in order. */
const queriesRun = () => h.state.fakes.flatMap((f) => f.queries);

const order = (fn: { mock: { invocationCallOrder: number[] } }, call = 0) => fn.mock.invocationCallOrder[call];

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.test");

  Object.assign(h.state, {
    memberRows: [],
    lookupError: null,
    clientThrows: false,
    inserts: [],
    invite: { token: "tok_invite", expires_at: "2027-01-01T00:00:00Z" },
    inviteError: null,
    lastCreatedMembership: null,
    fakes: [],
  });

  h.isStripeConfigured.mockReturnValue(true);
  h.getCustomerDefaultPaymentMethod.mockResolvedValue({ id: "pm_1", type: "card", last4: "4242", brand: "visa" });
  h.getToday.mockReturnValue(TODAY);

  seed();
  h.membersCreate.mockImplementation(async (input: Obj) => ({ id: NEW_MEMBER_ID, ...input }));
  h.membersDelete.mockResolvedValue(undefined);
  h.membershipsCreate.mockImplementation(async (input: Obj) => {
    h.state.lastCreatedMembership = { id: NEW_MEMBERSHIP_ID, autoPayEnabled: false, stripeCustomerId: null, ...input };
    return h.state.lastCreatedMembership;
  });
  h.membershipsUpdate.mockImplementation(async (input: Obj) => ({ ...h.state.lastCreatedMembership, ...input }));
  h.membershipsDelete.mockResolvedValue(undefined);
  h.appsApprove.mockResolvedValue({ id: APP_ID, status: "approved" });
  h.invitesCreate.mockResolvedValue({ id: "inv_1" });

  h.startSponsoredAutoPay.mockResolvedValue({
    membershipId: NEW_MEMBERSHIP_ID,
    subscriptionId: "sub_1",
    subscriptionStatus: "active",
    adopted: false,
    quote: { firstChargeOn: null },
  });
  h.createAutopaySetupLink.mockResolvedValue(link());
  h.issueAgreementSigningLink.mockResolvedValue({ signUrl: "https://app.example.test/sign/tok", signPath: "/sign/tok", expiresAt: "2027-02-01T00:00:00Z" });
  h.sendAgreementEmail.mockResolvedValue({ success: true });
  h.sendMemberInviteEmail.mockResolvedValue({ success: true });
  h.sendPaymentSetupEmail.mockResolvedValue({ success: true });
  h.sendSponsorshipApprovedEmail.mockResolvedValue({ success: true });

  h.createClient.mockImplementation(async () => {
    if (h.state.clientThrows) throw new Error("db unreachable");
    const fake = fakeSupabase(
      { members: h.state.memberRows as Row[] },
      { errors: h.state.lookupError ? { members: h.state.lookupError as DbError } : {} }
    );
    h.state.fakes.push(fake);
    return fake.client;
  });
  h.createServiceRoleClient.mockImplementation(() => ({
    from: (table: string) => ({
      insert: (row: Record<string, unknown>) => {
        h.state.inserts.push({ table, row });
        return {
          select: () => ({
            single: async () =>
              h.state.inviteError ? { data: null, error: h.state.inviteError } : { data: h.state.invite, error: null },
          }),
        };
      },
    }),
  }));

  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ===========================================================================
// Refusals: nothing is created
// ===========================================================================
describe("approveSponsoredRequest: refusals create nothing", () => {
  it("404 when the application does not exist", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(null);

    const error = await failureOf(run());

    expect(error.status).toBe(404);
    expectNothingHappened();
  });

  it("404 when the application belongs to another organization, without saying it exists", async () => {
    seed({ app: { organizationId: "org_other" } });

    const error = await failureOf(run());

    expect(error.status).toBe(404);
    expect(error.message).toBe("Application not found");
    expectNothingHappened();
  });

  it.each(["new", "returning"])("400 when the application is a %s application, not a sponsor request", async (kind) => {
    seed({ app: { kind } });

    const error = await failureOf(run());

    expect(error.status).toBe(400);
    expectNothingHappened();
  });

  it.each([
    ["no sponsor", { sponsorMemberId: null }],
    ["no relationship", { payerRelationship: null }],
  ])("400 when the request has %s", async (_label, app) => {
    seed({ app });

    const error = await failureOf(run());

    expect(error.status).toBe(400);
    expectNothingHappened();
  });

  it.each(["approved", "rejected"])("409 when the request is already %s", async (status) => {
    seed({ app: { status } });

    const error = await failureOf(run());

    expect(error.status).toBe(409);
    expectNothingHappened();
  });

  it("503 when Stripe is not configured, before anything is even loaded", async () => {
    h.isStripeConfigured.mockReturnValue(false);

    const error = await failureOf(run());

    expect(error.status).toBe(503);
    expect(h.appsGetByIdWithPlan).not.toHaveBeenCalled();
    expectNothingHappened();
  });

  it("404 when the plan on the request is gone", async () => {
    seed({ app: { plan: null } });

    const error = await failureOf(run());

    expect(error.status).toBe(404);
    expectNothingHappened();
  });

  it("404 when the organization is gone", async () => {
    h.orgsGetById.mockResolvedValue(null);

    const error = await failureOf(run());

    expect(error.status).toBe(404);
    expectNothingHappened();
  });

  it("404 when the sponsor is gone", async () => {
    h.membersGetById.mockResolvedValue(null);

    const error = await failureOf(run());

    expect(error.status).toBe(404);
    expectNothingHappened();
  });

  it("404 when the sponsor belongs to another organization", async () => {
    seed({ sponsor: { organizationId: "org_other" } });

    const error = await failureOf(run());

    expect(error.status).toBe(404);
    expectNothingHappened();
  });

  it.each([
    ["has no membership", null, /no membership/i],
    ["is cancelled", { status: "cancelled" }, /cancelled/i],
    ["is paid by someone else", { payerMemberId: "payer_9" }, /paid by someone else/i],
  ])("400 when the sponsor's own membership %s, in the third person", async (_label, membership, pattern) => {
    seed({ sponsorMembership: membership });

    const error = await failureOf(run());

    expect(error.status).toBe(400);
    expect(error.message).toMatch(pattern);
    expect(error.message).toMatch(/^The sponsor/);
    expectNothingHappened();
  });

  it("400 when a payment link is needed but the sponsor has no email", async () => {
    seed({ sponsor: { email: null }, sponsorMembership: { autoPayEnabled: false, paymentMethod: null, stripeCustomerId: null } });

    const error = await failureOf(run());

    expect(error.status).toBe(400);
    expect(error.message).toMatch(/no email/i);
    expectNothingHappened();
  });

  it.each([
    ["a next day on the 29th", "2026-12-28"],
    ["a malformed date", "soon"],
    ["a date over three years away", "2031-01-31"],
  ])("400 for %s", async (_label, paidThrough) => {
    seed({ app: { paidThrough } });

    const error = await failureOf(run());

    expect(error.status).toBe(400);
    expectNothingHappened();
  });

  it("400 when the plan has no price for the chosen frequency", async () => {
    seed({ app: { billingFrequency: "biannual", plan: { ...application().plan, pricing: { monthly: 50, biannual: 0, annual: 550 } } } });

    const error = await failureOf(run());

    expect(error.status).toBe(400);
    expect(error.message).toMatch(/no price/i);
    expectNothingHappened();
  });

  it("does not leave a SponsoredApprovalError looking like a plain Error", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(null);

    const error = await failureOf(run());

    expect(error.name).toBe("SponsoredApprovalError");
    expect(error).toBeInstanceOf(Error);
  });
});

// ===========================================================================
// The order of things
// ===========================================================================
describe("approveSponsoredRequest: order of operations", () => {
  it("creates the member, then the membership, then writes the sponsor on it, then approves, then bills", async () => {
    await run();

    expect(order(h.membersCreate)).toBeLessThan(order(h.membershipsCreate));
    expect(order(h.membershipsCreate)).toBeLessThan(order(h.membershipsUpdate));
    expect(order(h.membershipsUpdate)).toBeLessThan(order(h.appsApprove));
    expect(order(h.appsApprove)).toBeLessThan(order(h.startSponsoredAutoPay));
  });

  it("writes the sponsor as payer, with the relationship, before any Stripe call that moves money", async () => {
    await run();

    expect(h.membershipsUpdate).toHaveBeenCalledTimes(1);
    expect(h.membershipsUpdate.mock.calls[0][0]).toEqual({
      id: NEW_MEMBERSHIP_ID,
      payerMemberId: SPONSOR_ID,
      payerRelationship: "child",
    });
    expect(order(h.membershipsUpdate)).toBeLessThan(order(h.startSponsoredAutoPay));
  });

  it("also writes the payer before a payment link is made", async () => {
    seed({ sponsorMembership: { autoPayEnabled: false, paymentMethod: null, stripeCustomerId: null } });

    await run();

    expect(order(h.membershipsUpdate)).toBeLessThan(order(h.createAutopaySetupLink));
    expect(order(h.appsApprove)).toBeLessThan(order(h.createAutopaySetupLink));
  });

  it("marks the request approved with the reviewer, the new member and the new membership", async () => {
    await run();

    expect(h.appsApprove).toHaveBeenCalledTimes(1);
    expect(h.appsApprove).toHaveBeenCalledWith(APP_ID, ADMIN, NEW_MEMBER_ID, NEW_MEMBERSHIP_ID);
  });

  it("returns what it made", async () => {
    const result = await run();

    expect(result).toMatchObject({
      memberId: NEW_MEMBER_ID,
      membershipId: NEW_MEMBERSHIP_ID,
      autoPayStarted: true,
      paymentLinkSent: false,
    });
    expect(result.plan).toMatchObject({ ok: true, route: "card_on_file" });
    expect(result.warnings).toEqual([]);
  });
});

describe("approveSponsoredRequest: what is created", () => {
  it("creates the member from the request, with the date of birth and the sponsor's language", async () => {
    seed({
      app: {
        middleName: "Rose",
        preferredLanguage: "en",
        phone: "+15551230000",
        dateOfBirth: "2015-03-09",
        spouseName: null,
        children: [],
      },
      sponsor: { preferredLanguage: "fa" },
    });

    await run();

    expect(h.membersCreate).toHaveBeenCalledTimes(1);
    expect(h.membersCreate.mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      firstName: "Zaynab",
      middleName: "Rose",
      lastName: "Quill",
      phone: "+15551230000",
      dateOfBirth: "2015-03-09",
      preferredLanguage: "fa",
      emergencyContact: { name: "Sam Sponsor", phone: "+15559990000" },
    });
  });

  it("falls back to the request's language when the sponsor has none", async () => {
    seed({ app: { preferredLanguage: "fa" }, sponsor: { preferredLanguage: null } });

    await run();

    expect(h.membersCreate.mock.calls[0][0].preferredLanguage).toBe("fa");
  });

  it("creates a pending membership on the requested plan and schedule, never joined yet", async () => {
    seed({ app: { billingFrequency: "biannual", planId: "plan_1", paidMonths: 7, enrollmentFeeStatus: "paid" } });

    await run();

    expect(h.membershipsCreate.mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      memberId: NEW_MEMBER_ID,
      planId: "plan_1",
      status: "pending",
      billingFrequency: "biannual",
      paidMonths: 7,
      enrollmentFeeStatus: "paid",
      joinDate: null,
    });
  });

  it("records the next payment date and billing day from paid-through, and leaves them off when never paid", async () => {
    seed({ app: { paidThrough: "2026-12-31" } });
    await run();
    expect(h.membershipsCreate.mock.calls[0][0]).toMatchObject({ nextPaymentDue: "2027-01-01", billingAnniversaryDay: 1 });

    vi.clearAllMocks();
    seed({ app: { paidThrough: null } });
    h.membershipsCreate.mockImplementation(async (input: Obj) => ({ id: NEW_MEMBERSHIP_ID, ...input }));
    h.membershipsUpdate.mockImplementation(async (input: Obj) => ({ id: NEW_MEMBERSHIP_ID, ...input }));
    h.membersCreate.mockImplementation(async (input: Obj) => ({ id: NEW_MEMBER_ID, ...input }));
    h.appsApprove.mockResolvedValue({ id: APP_ID });
    await run();
    const created = h.membershipsCreate.mock.calls[0][0];
    expect(created.nextPaymentDue).toBeNull();
    expect("billingAnniversaryDay" in created).toBe(false);
  });

  it("marks a member eligible today when they already paid the 60 months, and not at 59", async () => {
    seed({ app: { paidMonths: 60 } });
    await run();
    expect(h.membershipsCreate.mock.calls[0][0].eligibleDate).toBe(TODAY);

    vi.clearAllMocks();
    seed({ app: { paidMonths: 59 } });
    h.membersCreate.mockImplementation(async (input: Obj) => ({ id: NEW_MEMBER_ID, ...input }));
    h.membershipsCreate.mockImplementation(async (input: Obj) => ({ id: NEW_MEMBERSHIP_ID, ...input }));
    h.membershipsUpdate.mockImplementation(async (input: Obj) => ({ id: NEW_MEMBERSHIP_ID, ...input }));
    h.appsApprove.mockResolvedValue({ id: APP_ID });
    await run();
    expect(h.membershipsCreate.mock.calls[0][0].eligibleDate).toBeNull();
  });

  it("gives the member the request's phone and address even though the sponsor filled the form", async () => {
    seed({ app: { address: { street: "", city: "", state: "", zip: "" } } });

    await run();

    expect(h.membersCreate.mock.calls[0][0].address).toEqual({ street: "", city: "", state: "", zip: "" });
  });
});

// ===========================================================================
// All-or-nothing until the request is approved
// ===========================================================================
describe("approveSponsoredRequest: failures before the request is approved undo everything", () => {
  it("member creation fails: nothing else happens and nothing needs deleting", async () => {
    const boom = new Error("members insert failed");
    h.membersCreate.mockRejectedValue(boom);

    await expect(run()).rejects.toBe(boom);

    expect(h.membershipsCreate).not.toHaveBeenCalled();
    expect(h.membersDelete).not.toHaveBeenCalled();
    expect(h.appsApprove).not.toHaveBeenCalled();
    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
  });

  it("membership creation fails: the member is deleted, the error is rethrown, nothing else runs", async () => {
    const boom = new Error("memberships insert failed");
    h.membershipsCreate.mockRejectedValue(boom);

    await expect(run()).rejects.toBe(boom);

    expect(h.membersDelete).toHaveBeenCalledTimes(1);
    expect(h.membersDelete).toHaveBeenCalledWith(NEW_MEMBER_ID);
    expect(h.membershipsDelete).not.toHaveBeenCalled(); // never created
    expect(h.membershipsUpdate).not.toHaveBeenCalled();
    expect(h.appsApprove).not.toHaveBeenCalled();
    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
    expect(h.sendAgreementEmail).not.toHaveBeenCalled();
    expect(h.sendSponsorshipApprovedEmail).not.toHaveBeenCalled();
  });

  it("the payer update fails: the membership AND the member are deleted, and nothing is billed", async () => {
    const boom = new Error("payer update failed");
    h.membershipsUpdate.mockRejectedValue(boom);

    await expect(run()).rejects.toBe(boom);

    expect(h.membershipsDelete).toHaveBeenCalledWith(NEW_MEMBERSHIP_ID);
    expect(h.membersDelete).toHaveBeenCalledWith(NEW_MEMBER_ID);
    expect(order(h.membershipsDelete)).toBeLessThan(order(h.membersDelete));
    expect(h.appsApprove).not.toHaveBeenCalled();
    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
    expect(h.sendAgreementEmail).not.toHaveBeenCalled();
    expect(h.sendMemberInviteEmail).not.toHaveBeenCalled();
    expect(h.sendSponsorshipApprovedEmail).not.toHaveBeenCalled();
  });

  it("a cleanup that itself fails does not hide the original error", async () => {
    const boom = new Error("payer update failed");
    h.membershipsUpdate.mockRejectedValue(boom);
    h.membershipsDelete.mockRejectedValue(new Error("delete failed"));
    h.membersDelete.mockRejectedValue(new Error("delete failed too"));

    await expect(run()).rejects.toBe(boom);

    expect(h.membersDelete).toHaveBeenCalled();
  });

  it("another admin got there first (approve returns null): membership and member are deleted and a 409 is thrown", async () => {
    h.appsApprove.mockResolvedValue(null);

    const error = await failureOf(run());

    expect(error.status).toBe(409);
    expect(h.membershipsDelete).toHaveBeenCalledWith(NEW_MEMBERSHIP_ID);
    expect(h.membersDelete).toHaveBeenCalledWith(NEW_MEMBER_ID);
    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
    expect(h.getCustomerDefaultPaymentMethod).toHaveBeenCalledTimes(1); // only the planning read
    for (const email of [h.sendAgreementEmail, h.sendMemberInviteEmail, h.sendPaymentSetupEmail, h.sendSponsorshipApprovedEmail]) {
      expect(email).not.toHaveBeenCalled();
    }
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
    expect(h.state.inserts).toEqual([]);
  });

  it("the losing admin's cleanup failing still ends in the 409", async () => {
    h.appsApprove.mockResolvedValue(null);
    h.membershipsDelete.mockRejectedValue(new Error("nope"));
    h.membersDelete.mockRejectedValue(new Error("nope"));

    const error = await failureOf(run());

    expect(error.status).toBe(409);
  });

  // The file header promises "Steps 1-2 are all-or-nothing", but the call that marks the
  // request approved is not inside any try/catch: if the database errors there (a blip, a
  // timeout, a dropped connection), the member and membership are left behind with the
  // request still pending, and the admin's retry creates a SECOND member.
  it("the approve call itself throws: the member and membership are removed so a retry does not duplicate them", async () => {
    h.appsApprove.mockRejectedValue(new Error("connection reset"));

    await expect(run()).rejects.toThrow("connection reset");

    expect(h.membershipsDelete).toHaveBeenCalledWith(NEW_MEMBERSHIP_ID);
    expect(h.membersDelete).toHaveBeenCalledWith(NEW_MEMBER_ID);
    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// Card route
// ===========================================================================
describe("approveSponsoredRequest: the sponsor's saved card", () => {
  it("looks the card up at Stripe on the sponsor's customer", async () => {
    await run();

    expect(h.getCustomerDefaultPaymentMethod).toHaveBeenCalledTimes(1);
    expect(h.getCustomerDefaultPaymentMethod).toHaveBeenCalledWith("cus_sponsor");
  });

  it("starts auto-pay on the sponsor's customer and that card, for the sponsor and the relationship", async () => {
    const { app } = seed({ app: { payerRelationship: "child" } });

    await run();

    expect(h.startSponsoredAutoPay).toHaveBeenCalledTimes(1);
    const args = h.startSponsoredAutoPay.mock.calls[0][0];
    expect(args).toMatchObject({
      organizationId: ORG,
      payerMemberId: SPONSOR_ID,
      payerRelationship: "child",
      payerCustomerId: "cus_sponsor",
      paymentMethodId: "pm_1",
      paymentMethodDetails: CARD,
    });
    expect(args.membership).toMatchObject({ id: NEW_MEMBERSHIP_ID, payerMemberId: SPONSOR_ID, payerRelationship: "child" });
    expect(args.beneficiary).toMatchObject({ id: NEW_MEMBER_ID, firstName: "Zaynab" });
    expect(args.plan).toBe(app.plan);
    expect(args.org).toMatchObject({ id: ORG });
  });

  it("does not make a payment link, an onboarding invite or a payment-setup email", async () => {
    await run();

    expect(h.createAutopaySetupLink).not.toHaveBeenCalled();
    expect(h.invitesCreate).not.toHaveBeenCalled();
    expect(h.sendPaymentSetupEmail).not.toHaveBeenCalled();
  });

  it("emails the sponsor the amount and the date, charged today", async () => {
    await run();

    expect(h.sendSponsorshipApprovedEmail).toHaveBeenCalledTimes(1);
    expect(h.sendSponsorshipApprovedEmail.mock.calls[0][0]).toMatchObject({
      to: "sam.sponsor@example.test",
      recipientName: "Sam",
      recipientMemberId: SPONSOR_ID,
      memberName: "Zaynab Quill",
      organizationId: ORG,
      amount: "562.00",
      chargedToday: true,
      chargeDate: TODAY,
      planName: "Family Plan",
      billingFrequency: "annual",
      paymentMethodLabel: "VISA ending 4242",
      language: "en",
    });
  });

  it("says the first charge is on the due date when it is deferred", async () => {
    seed({ app: { paidThrough: "2026-12-31" } });
    h.startSponsoredAutoPay.mockResolvedValue({ subscriptionStatus: "trialing", quote: { firstChargeOn: "2027-01-01" } });

    await run();

    expect(h.sendSponsorshipApprovedEmail.mock.calls[0][0]).toMatchObject({ chargedToday: false, chargeDate: "2027-01-01" });
  });

  it("tells the sponsor they sign when the agreement went to them", async () => {
    await run(); // no request email, so the sponsor signs

    expect(h.sendSponsorshipApprovedEmail.mock.calls[0][0].sponsorSigns).toBe(true);
  });

  it("tells the sponsor they do not sign when the member signs for themselves", async () => {
    seed({ app: { email: "zaynab@example.test" } });

    await run();

    expect(h.sendSponsorshipApprovedEmail.mock.calls[0][0].sponsorSigns).toBe(false);
  });

  it("uses a generic card label when the saved card has no details", async () => {
    seed({ sponsorMembership: { paymentMethod: { type: "card" } } });

    await run();

    expect(h.sendSponsorshipApprovedEmail.mock.calls[0][0].paymentMethodLabel).toBe("your card on file");
  });

  it("does not email a confirmation when the sponsor has no email address", async () => {
    seed({ sponsor: { email: null } });

    const result = await run();

    expect(result.autoPayStarted).toBe(true);
    expect(h.sendSponsorshipApprovedEmail).not.toHaveBeenCalled();
  });

  it("still succeeds when the confirmation email throws", async () => {
    h.sendSponsorshipApprovedEmail.mockRejectedValue(new Error("resend down"));

    const result = await run();

    expect(result.autoPayStarted).toBe(true);
    expect(h.membersDelete).not.toHaveBeenCalled();
  });
});

describe("approveSponsoredRequest: a card the ledger knows about but Stripe does not", () => {
  it.each([
    ["has no default card", () => h.getCustomerDefaultPaymentMethod.mockResolvedValue(null)],
    ["throws", () => h.getCustomerDefaultPaymentMethod.mockRejectedValue(new Error("No such customer"))],
  ])("falls back to a payment link when Stripe %s", async (_label, arrange) => {
    arrange();

    const result = await run();

    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.createAutopaySetupLink).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ autoPayStarted: false, paymentLinkSent: true });
    expect(result.plan).toMatchObject({ route: "payment_link", linkReason: "no_card" });
    expect(h.sendSponsorshipApprovedEmail).not.toHaveBeenCalled();
  });

  it("when Stripe is down and the sponsor has no email, refuses before creating anything", async () => {
    seed({ sponsor: { email: null } });
    h.getCustomerDefaultPaymentMethod.mockRejectedValue(new Error("Stripe is down"));

    const error = await failureOf(run());

    expect(error.status).toBe(400);
    expectNothingHappened();
  });

  it.each([
    ["auto-pay is off", { autoPayEnabled: false }],
    ["there is no saved card", { paymentMethod: null }],
    ["there is no Stripe customer", { stripeCustomerId: null }],
  ])("does not even ask Stripe when %s on the sponsor's membership", async (_label, membership) => {
    seed({ sponsorMembership: membership });

    const result = await run();

    expect(h.getCustomerDefaultPaymentMethod).not.toHaveBeenCalled();
    expect(result.plan).toMatchObject({ route: "payment_link", linkReason: "no_card" });
  });
});

// ===========================================================================
// Link route
// ===========================================================================
describe("approveSponsoredRequest: the payment-link route", () => {
  const noCard = { autoPayEnabled: false, paymentMethod: null, stripeCustomerId: null };

  it("makes the link for the sponsor and the NEW member's membership", async () => {
    seed({ sponsorMembership: noCard });

    await run();

    expect(h.createAutopaySetupLink).toHaveBeenCalledTimes(1);
    expect(h.createAutopaySetupLink).toHaveBeenCalledWith({
      organizationId: ORG,
      membershipId: NEW_MEMBERSHIP_ID,
      memberId: NEW_MEMBER_ID,
      payerMemberId: SPONSOR_ID,
    });
  });

  it("records an onboarding invite for the link", async () => {
    seed({ sponsorMembership: noCard });
    h.createAutopaySetupLink.mockResolvedValue(link({ setupIntentId: "seti_42", duesChargeCents: 56200 }));

    await run();

    expect(h.invitesCreate).toHaveBeenCalledTimes(1);
    expect(h.invitesCreate.mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      membershipId: NEW_MEMBERSHIP_ID,
      memberId: NEW_MEMBER_ID,
      paymentMethod: "stripe",
      stripeSetupIntentId: "seti_42",
      enrollmentFeeAmount: 0,
      includesEnrollmentFee: false,
      duesAmount: 562,
      plannedAmount: 562,
      billingFrequency: "annual",
    });
  });

  it("emails the sponsor the link, naming the member they are paying for", async () => {
    seed({ sponsorMembership: noCard });

    const result = await run();

    expect(h.sendPaymentSetupEmail).toHaveBeenCalledTimes(1);
    expect(h.sendPaymentSetupEmail.mock.calls[0][0]).toMatchObject({
      to: "sam.sponsor@example.test",
      memberName: "Sam",
      memberId: SPONSOR_ID,
      organizationId: ORG,
      checkoutUrl: "https://pay.example.test/setup/abc",
      planName: "Family Plan",
      duesAmount: 562,
      billingFrequency: "annual",
      language: "en",
      payingForName: "Zaynab Quill",
    });
    expect(result).toMatchObject({ paymentLinkSent: true, autoPayStarted: false });
  });

  it("names a member with a middle name in full", async () => {
    seed({ app: { middleName: "Rose" }, sponsorMembership: noCard });

    await run();

    expect(h.sendPaymentSetupEmail.mock.calls[0][0].payingForName).toBe("Zaynab Rose Quill");
  });

  it("does not start auto-pay and does not send the card-route confirmation", async () => {
    seed({ sponsorMembership: noCard });

    await run();

    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.sendSponsorshipApprovedEmail).not.toHaveBeenCalled();
  });

  it("is also the route when an enrollment fee is owed, even with a saved card", async () => {
    seed({ app: { enrollmentFeeStatus: "unpaid" } });
    h.createAutopaySetupLink.mockResolvedValue(link({ includesEnrollmentFee: true, enrollmentFeeChargeCents: 10000 }));

    const result = await run();

    expect(result.plan).toMatchObject({ route: "payment_link", linkReason: "enrollment_fee" });
    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.createAutopaySetupLink).toHaveBeenCalledTimes(1);
    expect(h.invitesCreate.mock.calls[0][0]).toMatchObject({ includesEnrollmentFee: true, enrollmentFeeAmount: 100 });
    expect(h.sendPaymentSetupEmail.mock.calls[0][0]).toMatchObject({ enrollmentFee: 100 });
  });

  it("is also the route when past dues are owed, and the email carries them", async () => {
    seed({ app: { paidThrough: "2025-12-31" } });
    h.createAutopaySetupLink.mockResolvedValue(
      link({ arrears: { arrearsMonths: 11, chargeAmountCents: 57200, periodLabel: "Jan – Nov 2026" } })
    );

    const result = await run();

    expect(result.plan).toMatchObject({ route: "payment_link", linkReason: "past_dues" });
    expect(h.startSponsoredAutoPay).not.toHaveBeenCalled();
    expect(h.sendPaymentSetupEmail.mock.calls[0][0]).toMatchObject({
      arrearsAmount: 572,
      arrearsMonths: 11,
      arrearsPeriod: "Jan – Nov 2026",
    });
  });

  it("leaves the past-dues and enrollment-fee lines off the email when nothing is owed", async () => {
    seed({ sponsorMembership: noCard });

    await run();

    const sent = h.sendPaymentSetupEmail.mock.calls[0][0];
    expect(sent.enrollmentFee).toBeUndefined();
    expect(sent.arrearsAmount).toBeUndefined();
    expect(sent.arrearsMonths).toBeUndefined();
    expect(sent.arrearsPeriod).toBeUndefined();
  });

  it("gives the sponsor's language to the email", async () => {
    seed({ sponsor: { preferredLanguage: "fa" }, sponsorMembership: noCard });

    await run();

    expect(h.sendPaymentSetupEmail.mock.calls[0][0].language).toBe("fa");
  });

  it("gives a first-charge date for a member who is paid through a future date", async () => {
    seed({ app: { paidThrough: "2026-12-31" }, sponsorMembership: noCard });
    h.createAutopaySetupLink.mockResolvedValue(link({ nextPaymentDue: "2027-01-01" }));

    await run();

    expect(h.sendPaymentSetupEmail.mock.calls[0][0].firstChargeDate).toEqual(expect.stringMatching(/2026|2027/));
  });

  it("reports a failed link email as a warning, and keeps the member", async () => {
    seed({ sponsorMembership: noCard });
    h.sendPaymentSetupEmail.mockResolvedValue({ success: false, error: "mailbox full" });

    const result = await run();

    expect(result.paymentLinkSent).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/mailbox full/);
    expect(h.membersDelete).not.toHaveBeenCalled();
    expect(h.membershipsDelete).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// After the request is approved nothing is ever deleted
// ===========================================================================
describe("approveSponsoredRequest: failures after approval become warnings, never deletes", () => {
  function expectNothingDeleted() {
    expect(h.membersDelete).not.toHaveBeenCalled();
    expect(h.membershipsDelete).not.toHaveBeenCalled();
  }

  it("startSponsoredAutoPay throws: the result comes back with a warning", async () => {
    h.startSponsoredAutoPay.mockRejectedValue(new Error("card_declined"));

    const result = await run();

    expect(result.autoPayStarted).toBe(false);
    expect(result.paymentLinkSent).toBe(false);
    expect(result.memberId).toBe(NEW_MEMBER_ID);
    expect(result.warnings.join(" ")).toMatch(/Auto-pay did not start/);
    expect(result.warnings.join(" ")).toMatch(/card_declined/);
    expectNothingDeleted();
    expect(h.sendSponsorshipApprovedEmail).not.toHaveBeenCalled();
  });

  it("startSponsoredAutoPay throws something that is not an Error", async () => {
    h.startSponsoredAutoPay.mockRejectedValue("boom");

    const result = await run();

    expect(result.autoPayStarted).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/unknown error/);
    expectNothingDeleted();
  });

  it("createAutopaySetupLink throws: a warning, no email, no invite, nothing deleted", async () => {
    seed({ sponsorMembership: { autoPayEnabled: false, paymentMethod: null, stripeCustomerId: null } });
    h.createAutopaySetupLink.mockRejectedValue(new Error("Plan not found"));

    const result = await run();

    expect(result.paymentLinkSent).toBe(false);
    expect(result.autoPayStarted).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/payment link was not sent/i);
    expect(result.warnings.join(" ")).toMatch(/Plan not found/);
    expect(h.invitesCreate).not.toHaveBeenCalled();
    expect(h.sendPaymentSetupEmail).not.toHaveBeenCalled();
    expectNothingDeleted();
  });

  it("the onboarding invite fails to save: a warning, and nothing deleted", async () => {
    seed({ sponsorMembership: { autoPayEnabled: false, paymentMethod: null, stripeCustomerId: null } });
    h.invitesCreate.mockRejectedValue(new Error("insert failed"));

    const result = await run();

    expect(result.paymentLinkSent).toBe(false);
    expect(result.warnings.length).toBeGreaterThan(0);
    expectNothingDeleted();
  });

  it("billing failing does not stop the agreement and the portal invite from going out", async () => {
    seed({ app: { email: "zaynab@example.test" } });
    h.startSponsoredAutoPay.mockRejectedValue(new Error("stripe down"));

    const result = await run();

    expect(result.agreementSentTo).toBe("member");
    expect(result.memberInvited).toBe(true);
    expectNothingDeleted();
  });

  it.each(["incomplete", "past_due", "unpaid", "canceled"])(
    "a subscription that came back %s: auto-pay is on, there is a warning, and no confirmation email says 'charged'",
    async (subscriptionStatus) => {
      h.startSponsoredAutoPay.mockResolvedValue({ subscriptionStatus, quote: { firstChargeOn: null } });

      const result = await run();

      expect(result.autoPayStarted).toBe(true);
      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings.join(" ")).toMatch(/declined/i);
      expect(h.sendSponsorshipApprovedEmail).not.toHaveBeenCalled();
      expectNothingDeleted();
    }
  );

  it.each(["active", "trialing"])("a subscription that came back %s sends the confirmation and no warning", async (subscriptionStatus) => {
    h.startSponsoredAutoPay.mockResolvedValue({ subscriptionStatus, quote: { firstChargeOn: null } });

    const result = await run();

    expect(result.warnings).toEqual([]);
    expect(h.sendSponsorshipApprovedEmail).toHaveBeenCalledTimes(1);
  });

  it("an agreement that cannot be issued is a warning", async () => {
    h.issueAgreementSigningLink.mockRejectedValue(new Error("no template"));

    const result = await run();

    expect(result.agreementSentTo).toBeNull();
    expect(result.warnings.join(" ")).toMatch(/agreement email was not sent/i);
    expect(result.autoPayStarted).toBe(true);
    expectNothingDeleted();
  });

  it("an agreement email that reports failure is a warning", async () => {
    h.sendAgreementEmail.mockResolvedValue({ success: false, error: "bounced" });

    const result = await run();

    expect(result.agreementSentTo).toBeNull();
    expect(result.warnings.join(" ")).toMatch(/agreement email was not sent/i);
    expectNothingDeleted();
  });
});

// ===========================================================================
// The email rule
// ===========================================================================
describe("approveSponsoredRequest: the email rule", () => {
  function memberRow(email: string, o: Row = {}): Row {
    return { id: "existing_1", organization_id: ORG, email, first_name: "Existing", middle_name: null, last_name: "Person", ...o };
  }

  describe("an email nobody else uses", () => {
    beforeEach(() => {
      seed({ app: { email: "zaynab@example.test" } });
    });

    it("creates the member with that email", async () => {
      await run();

      expect(h.membersCreate.mock.calls[0][0].email).toBe("zaynab@example.test");
    });

    it("emails the agreement to the MEMBER, with no sponsor as signer", async () => {
      const result = await run();

      expect(h.issueAgreementSigningLink).toHaveBeenCalledTimes(1);
      const issued = h.issueAgreementSigningLink.mock.calls[0][0];
      expect(issued).toMatchObject({ organizationId: ORG, membershipId: NEW_MEMBERSHIP_ID, memberId: NEW_MEMBER_ID, language: "en" });
      expect(issued.signerMemberId).toBeUndefined();
      expect(issued.alignTemplateToLanguage).toBeUndefined();

      expect(h.sendAgreementEmail).toHaveBeenCalledTimes(1);
      const sent = h.sendAgreementEmail.mock.calls[0][0];
      expect(sent).toMatchObject({ to: "zaynab@example.test", memberName: "Zaynab Quill", memberId: NEW_MEMBER_ID, organizationId: ORG });
      expect(sent.onBehalfOfName).toBeUndefined();
      expect(result.agreementSentTo).toBe("member");
    });

    it("saves a portal invite row for the member and emails it", async () => {
      const result = await run();

      expect(h.state.inserts).toEqual([
        { table: "member_invites", row: { organization_id: ORG, member_id: NEW_MEMBER_ID, email: "zaynab@example.test" } },
      ]);
      expect(h.sendMemberInviteEmail).toHaveBeenCalledTimes(1);
      expect(h.sendMemberInviteEmail.mock.calls[0][0]).toMatchObject({
        to: "zaynab@example.test",
        memberName: "Zaynab Quill",
        memberId: NEW_MEMBER_ID,
        organizationId: ORG,
        inviteUrl: "https://app.example.test/portal/accept-invite?token=tok_invite",
        expiresAt: "2027-01-01T00:00:00Z",
        language: "en",
      });
      expect(result.memberInvited).toBe(true);
    });

    it("an invite that cannot be saved is a warning and the invite email is not sent", async () => {
      h.state.inviteError = { message: "duplicate" };

      const result = await run();

      expect(result.memberInvited).toBe(false);
      expect(h.sendMemberInviteEmail).not.toHaveBeenCalled();
      expect(result.warnings.join(" ")).toMatch(/portal invite was not sent/i);
      expect(h.membersDelete).not.toHaveBeenCalled();
    });

    it("an invite email that reports failure leaves memberInvited false", async () => {
      h.sendMemberInviteEmail.mockResolvedValue({ success: false });

      const result = await run();

      expect(result.memberInvited).toBe(false);
    });

    it("the member's agreement and invite go out in the member's language (the sponsor's)", async () => {
      seed({ app: { email: "zaynab@example.test" }, sponsor: { preferredLanguage: "fa" } });

      await run();

      expect(h.issueAgreementSigningLink.mock.calls[0][0].language).toBe("fa");
      expect(h.sendAgreementEmail.mock.calls[0][0].language).toBe("fa");
      expect(h.sendMemberInviteEmail.mock.calls[0][0].language).toBe("fa");
    });

    it("only looks for the email inside this organization", async () => {
      h.state.memberRows = [memberRow("zaynab@example.test", { organization_id: "org_other" })];

      await run();

      expect(h.membersCreate.mock.calls[0][0].email).toBe("zaynab@example.test");
      const lookup = queriesRun().find((q) => q.calls.some(([m, a]) => m === "ilike" && a[0] === "email"));
      expect(lookup).toBeDefined();
      expect(lookup!.calls).toContainEqual(["eq", ["organization_id", ORG]]);
    });

    it("a near miss through the SQL wildcard '_' does not count as taken", async () => {
      // "a_@..." as an ILIKE pattern also matches "ab@...", but they are different addresses.
      seed({ app: { email: "a_@example.test" } });
      h.state.memberRows = [memberRow("ab@example.test")];

      await run();

      expect(h.membersCreate.mock.calls[0][0].email).toBe("a_@example.test");
    });

    it("a near miss through '%' does not count as taken either", async () => {
      seed({ app: { email: "a%@example.test" } });
      h.state.memberRows = [memberRow("abc@example.test")];

      await run();

      expect(h.membersCreate.mock.calls[0][0].email).toBe("a%@example.test");
    });
  });

  describe("no email on the request", () => {
    it("creates the member with a null email and makes no lookup", async () => {
      await run();

      expect(h.membersCreate.mock.calls[0][0].email).toBeNull();
      expect(h.createClient).not.toHaveBeenCalled(); // no email lookup at all (the name lookup is preview-only)
      expect(queriesRun()).toEqual([]);
    });

    it("emails the agreement to the SPONSOR to sign on the member's behalf", async () => {
      const result = await run();

      expect(h.issueAgreementSigningLink).toHaveBeenCalledTimes(1);
      expect(h.issueAgreementSigningLink.mock.calls[0][0]).toMatchObject({
        organizationId: ORG,
        membershipId: NEW_MEMBERSHIP_ID,
        memberId: NEW_MEMBER_ID, // the agreement is the new member's...
        signerMemberId: SPONSOR_ID, // ...the signer is the sponsor
        alignTemplateToLanguage: true,
        language: "en",
      });
      expect(h.sendAgreementEmail).toHaveBeenCalledTimes(1);
      expect(h.sendAgreementEmail.mock.calls[0][0]).toMatchObject({
        to: "sam.sponsor@example.test",
        memberName: "Sam Sponsor",
        memberId: SPONSOR_ID,
        organizationId: ORG,
        onBehalfOfName: "Zaynab Quill",
      });
      expect(result.agreementSentTo).toBe("sponsor");
    });

    it("sends no portal invite and writes no invite row", async () => {
      const result = await run();

      expect(h.state.inserts).toEqual([]);
      expect(h.createServiceRoleClient).not.toHaveBeenCalled();
      expect(h.sendMemberInviteEmail).not.toHaveBeenCalled();
      expect(result.memberInvited).toBe(false);
    });

    it("signs in the sponsor's language", async () => {
      seed({ sponsor: { preferredLanguage: "fa" } });

      await run();

      expect(h.issueAgreementSigningLink.mock.calls[0][0].language).toBe("fa");
      expect(h.sendAgreementEmail.mock.calls[0][0].language).toBe("fa");
    });

    it("warns when the sponsor has no email either, because nobody can be sent the agreement", async () => {
      seed({ sponsor: { email: null }, sponsorMembership: { autoPayEnabled: true } });
      // The card route needs no email, so this approval is allowed.
      const result = await run();

      expect(result.agreementSentTo).toBeNull();
      expect(h.sendAgreementEmail).not.toHaveBeenCalled();
      expect(result.warnings.join(" ")).toMatch(/agreement email was not sent/i);
    });
  });

  describe("an email that already belongs to a member", () => {
    beforeEach(() => {
      seed({ app: { email: "sam@example.com" } });
    });

    it.each([
      ["the same letter case", "sam@example.com"],
      ["a different letter case (on file 'Sam@Example.com')", "Sam@Example.com"],
      ["all capitals on file", "SAM@EXAMPLE.COM"],
    ])("creates the member with a null email when it is on file in %s", async (_label, onFile) => {
      h.state.memberRows = [memberRow(onFile)];

      await run();

      expect(h.membersCreate.mock.calls[0][0].email).toBeNull();
    });

    it("sends the agreement to the sponsor, with the sponsor as signer, and no invite", async () => {
      h.state.memberRows = [memberRow("Sam@Example.com")];

      const result = await run();

      expect(h.issueAgreementSigningLink.mock.calls[0][0]).toMatchObject({ signerMemberId: SPONSOR_ID, memberId: NEW_MEMBER_ID });
      expect(h.sendAgreementEmail.mock.calls[0][0]).toMatchObject({
        to: "sam.sponsor@example.test",
        onBehalfOfName: "Zaynab Quill",
      });
      expect(h.state.inserts).toEqual([]);
      expect(h.sendMemberInviteEmail).not.toHaveBeenCalled();
      expect(result).toMatchObject({ agreementSentTo: "sponsor", memberInvited: false });
    });

    it("still approves and bills the member", async () => {
      h.state.memberRows = [memberRow("sam@example.com")];

      const result = await run();

      expect(result.autoPayStarted).toBe(true);
    });
  });

  describe("when the email lookup itself fails", () => {
    beforeEach(() => {
      seed({ app: { email: "zaynab@example.test" } });
    });

    it.each([
      ["the database returns an error", () => (h.state.lookupError = { message: "permission denied" })],
      ["the client cannot be created", () => (h.state.clientThrows = true)],
    ])("treats the email as taken when %s", async (_label, arrange) => {
      arrange();

      const result = await run();

      expect(h.membersCreate.mock.calls[0][0].email).toBeNull();
      expect(h.sendMemberInviteEmail).not.toHaveBeenCalled();
      expect(h.state.inserts).toEqual([]);
      expect(h.sendAgreementEmail.mock.calls[0][0]).toMatchObject({ to: "sam.sponsor@example.test", onBehalfOfName: "Zaynab Quill" });
      expect(result.agreementSentTo).toBe("sponsor");
    });
  });
});

// ===========================================================================
// previewSponsoredApproval
// ===========================================================================
describe("previewSponsoredApproval", () => {
  function expectNothingChanged() {
    for (const fn of [
      h.membersCreate,
      h.membershipsCreate,
      h.membershipsUpdate,
      h.membersDelete,
      h.membershipsDelete,
      h.appsApprove,
      h.startSponsoredAutoPay,
      h.createAutopaySetupLink,
      h.invitesCreate,
      h.issueAgreementSigningLink,
      h.sendAgreementEmail,
      h.sendMemberInviteEmail,
      h.sendPaymentSetupEmail,
      h.sendSponsorshipApprovedEmail,
      h.createServiceRoleClient,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(h.state.inserts).toEqual([]);
  }

  it("creates, charges and sends nothing, and never calls Stripe", async () => {
    seed({ app: { email: "zaynab@example.test", enrollmentFeeStatus: "unpaid", paidThrough: "2025-12-31" } });

    await preview();

    expectNothingChanged();
    expect(h.getCustomerDefaultPaymentMethod).not.toHaveBeenCalled();
  });

  it("works even when Stripe is not configured", async () => {
    h.isStripeConfigured.mockReturnValue(false);

    const result = await preview();

    expect(result.plan.ok).toBe(true);
    expect(h.isStripeConfigured).not.toHaveBeenCalled();
  });

  it("refuses the same way approval does when the request cannot be found or is not a sponsor request", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(null);
    expect((await failureOf(preview())).status).toBe(404);

    seed({ app: { kind: "returning" } });
    expect((await failureOf(preview())).status).toBe(400);

    seed({ app: { organizationId: "org_other" } });
    expect((await failureOf(preview())).status).toBe(404);
  });

  it("describes the sponsor", async () => {
    seed({ sponsor: { middleName: "Ali" } });

    const result = await preview();

    expect(result.sponsor).toEqual({
      id: SPONSOR_ID,
      name: "Sam Ali Sponsor",
      email: "sam.sponsor@example.test",
      hasCard: true,
      cardLabel: "VISA ending 4242",
    });
  });

  it.each([
    ["a bank account", { type: "us_bank_account", last4: "6789" }, "BANK ACCOUNT ending 6789"],
    ["a card with no brand", { type: "card", last4: "1234" }, "CARD ending 1234"],
    ["a saved method with no last four", { type: "card", brand: "visa" }, null],
  ])("labels %s", async (_label, paymentMethod, expected) => {
    seed({ sponsorMembership: { paymentMethod } });

    const result = await preview();

    expect(result.sponsor.cardLabel).toBe(expected);
  });

  it.each([
    ["auto-pay is off", { autoPayEnabled: false }],
    ["there is no payment method", { paymentMethod: null }],
    ["there is no Stripe customer", { stripeCustomerId: null }],
  ])("says the sponsor has no card when %s, with no label", async (_label, membership) => {
    seed({ sponsorMembership: membership });

    const result = await preview();

    expect(result.sponsor.hasCard).toBe(false);
    expect(result.sponsor.cardLabel).toBeNull();
    expect(result.plan).toMatchObject({ ok: true, route: "payment_link", linkReason: "no_card" });
  });

  it("returns a plan that is not ok instead of throwing when the sponsor cannot sponsor", async () => {
    seed({ sponsorMembership: { status: "cancelled" } });

    const result = await preview();

    expect(result.plan.ok).toBe(false);
    expect((result.plan as { error: string }).error).toMatch(/^The sponsor/);
  });

  describe("emailInUse, invitesMember and agreementGoesTo", () => {
    const row = (email: string): Row => ({ id: "existing_1", organization_id: ORG, email, first_name: "E", middle_name: null, last_name: "P" });

    it("an unused email: the member is invited and signs", async () => {
      seed({ app: { email: "zaynab@example.test" } });

      const result = await preview();

      expect(result).toMatchObject({ emailInUse: false, invitesMember: true, agreementGoesTo: "member" });
    });

    it.each([["zaynab@example.test"], ["Zaynab@Example.TEST"]])("a taken email (on file as %s): no invite, the sponsor signs", async (onFile) => {
      seed({ app: { email: "zaynab@example.test" } });
      h.state.memberRows = [row(onFile)];

      const result = await preview();

      expect(result).toMatchObject({ emailInUse: true, invitesMember: false, agreementGoesTo: "sponsor" });
    });

    it("no email on the request: no invite, the sponsor signs", async () => {
      const result = await preview();

      expect(result).toMatchObject({ emailInUse: false, invitesMember: false, agreementGoesTo: "sponsor" });
      expect(queriesRun().some((q) => q.calls.some(([m, a]) => m === "ilike" && a[0] === "email"))).toBe(false);
    });

    it("no email on the request and none on the sponsor: nobody", async () => {
      seed({ sponsor: { email: null } });

      expect((await preview()).agreementGoesTo).toBe("nobody");
    });

    it("a taken email and a sponsor with no email: nobody", async () => {
      seed({ app: { email: "zaynab@example.test" }, sponsor: { email: null } });
      h.state.memberRows = [row("zaynab@example.test")];

      expect((await preview()).agreementGoesTo).toBe("nobody");
    });

    it("an email lookup that fails counts as taken, as it does at approval", async () => {
      seed({ app: { email: "zaynab@example.test" } });
      h.state.lookupError = { message: "boom" };

      const result = await preview();

      expect(result).toMatchObject({ emailInUse: true, invitesMember: false, agreementGoesTo: "sponsor" });
    });

    it("agrees with what approval then does", async () => {
      seed({ app: { email: "Zaynab@example.test".toLowerCase() } });
      h.state.memberRows = [row("ZAYNAB@EXAMPLE.TEST")];

      const shown = await preview();
      const done = await run();

      expect(shown.agreementGoesTo).toBe(done.agreementSentTo);
      expect(shown.invitesMember).toBe(done.memberInvited);
    });
  });

  describe("possibleDuplicates", () => {
    const person = (id: string, first: string, last: string, extra: Row = {}): Row => ({
      id,
      organization_id: ORG,
      email: null,
      first_name: first,
      middle_name: null,
      last_name: last,
      ...extra,
    });

    it("lists members with the same first and last name, ignoring letter case", async () => {
      h.state.memberRows = [person("m1", "ZAYNAB", "quill", { middle_name: "Rose" }), person("m2", "Zaynab", "Other")];

      const result = await preview();

      expect(result.possibleDuplicates).toEqual([{ memberId: "m1", name: "ZAYNAB Rose quill" }]);
    });

    it("does not list members of another organization", async () => {
      h.state.memberRows = [person("m1", "Zaynab", "Quill", { organization_id: "org_other" })];

      expect((await preview()).possibleDuplicates).toEqual([]);
    });

    it("is empty when nobody matches", async () => {
      h.state.memberRows = [person("m2", "Someone", "Else")];

      expect((await preview()).possibleDuplicates).toEqual([]);
    });

    it("shows at most five", async () => {
      h.state.memberRows = Array.from({ length: 8 }, (_, i) => person(`m${i}`, "Zaynab", "Quill"));

      expect((await preview()).possibleDuplicates).toHaveLength(5);
    });

    it("cannot be turned into a wildcard search by a '%' or '_' in the name", async () => {
      seed({ app: { firstName: "Z%", lastName: "Q_" } });
      h.state.memberRows = [person("m1", "Zaynab", "Quill"), person("m2", "Zed", "Qx")];

      const result = await preview();

      // "Z%" and "Q_" lose their pattern characters and become "Z" and "Q": exact matches only.
      expect(result.possibleDuplicates).toEqual([]);
    });

    it("is empty, not an error, when the lookup fails", async () => {
      h.state.lookupError = { message: "boom" };

      expect((await preview()).possibleDuplicates).toEqual([]);
    });
  });

  describe("the values the admin is editing win over what is saved", () => {
    it("undefined means use what is saved", async () => {
      seed({ app: { paidThrough: "2025-12-31" } });

      const result = await preview({});

      expect(result.plan).toMatchObject({ ok: true, route: "payment_link", linkReason: "past_dues" });
      expect((result.plan as { arrears: { arrearsMonths: number } }).arrears.arrearsMonths).toBe(11);
    });

    it("with no values at all, the saved ones are used", async () => {
      seed({ app: { paidThrough: "2026-12-31" } });

      const result = await preview();

      expect(result.plan).toMatchObject({ ok: true, nextPaymentDue: "2027-01-01", firstChargeOn: "2027-01-01" });
    });

    it("a date overrides the saved one", async () => {
      seed({ app: { paidThrough: null } });

      const result = await preview({ paidThrough: "2026-12-31" });

      expect(result.plan).toMatchObject({ ok: true, nextPaymentDue: "2027-01-01", firstChargeOn: "2027-01-01", dueNowCents: 0 });
    });

    it("an empty string means never paid, overriding a saved date", async () => {
      seed({ app: { paidThrough: "2025-12-31" } });

      const result = await preview({ paidThrough: "" });

      expect(result.plan).toMatchObject({ ok: true, route: "card_on_file", nextPaymentDue: null, billingDay: null, firstChargeOn: null });
    });

    it("null means never paid too", async () => {
      seed({ app: { paidThrough: "2025-12-31" } });

      const result = await preview({ paidThrough: null });

      expect(result.plan).toMatchObject({ ok: true, nextPaymentDue: null });
    });

    it("the enrollment fee status overrides the saved one", async () => {
      seed({ app: { enrollmentFeeStatus: "waived" } });

      const unpaid = await preview({ enrollmentFeeStatus: "unpaid" });

      expect(unpaid.plan).toMatchObject({ ok: true, route: "payment_link", linkReason: "enrollment_fee", enrollmentFeeChargeCents: 10000 });

      seed({ app: { enrollmentFeeStatus: "unpaid" } });
      const waived = await preview({ enrollmentFeeStatus: "waived" });

      expect(waived.plan).toMatchObject({ ok: true, route: "card_on_file", enrollmentFeeChargeCents: 0 });
    });

    it("a bad edited date gives a plan that is not ok, and still creates nothing", async () => {
      const result = await preview({ paidThrough: "2026-12-28" });

      expect(result.plan.ok).toBe(false);
      expectNothingChanged();
    });
  });
});
