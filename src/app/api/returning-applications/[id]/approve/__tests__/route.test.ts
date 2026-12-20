/**
 * POST /api/returning-applications/[id]/approve
 *
 * A sponsor request (kind "sponsored") is routed to approveSponsoredRequest and must never
 * reach the old returning-member path: that path emails the NEW member their own payment
 * link and has no idea about a payer, so running it for a sponsored request would bill the
 * wrong person. Every other kind must still take the old path untouched.
 *
 * Mocked: auth, Supabase's user lookup, every DB service, onboarding, and the sponsored
 * approval itself (it has its own tests). Real: the route.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  getOrganizationId: vi.fn(),
  getUser: vi.fn(),
  appsGetByIdWithPlan: vi.fn(),
  appsApprove: vi.fn(),
  membersGetByEmail: vi.fn(),
  membersCreate: vi.fn(),
  membersDelete: vi.fn(),
  membershipsCreate: vi.fn(),
  membershipsDelete: vi.fn(),
  plansGetById: vi.fn(),
  orgsGetById: vi.fn(),
  getToday: vi.fn(),
  orchestrateOnboarding: vi.fn(),
  approveSponsoredRequest: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status || 200 }),
  },
}));
vi.mock("@/lib/auth/get-organization-id", () => ({ getOrganizationId: h.getOrganizationId }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: h.getUser } }),
}));
vi.mock("@/lib/database/returning-applications", () => ({
  ReturningApplicationsService: { getByIdWithPlan: h.appsGetByIdWithPlan, approve: h.appsApprove },
}));
vi.mock("@/lib/database/members", () => ({
  MembersService: { getByEmail: h.membersGetByEmail, create: h.membersCreate, delete: h.membersDelete },
}));
vi.mock("@/lib/database/memberships", () => ({
  MembershipsService: { create: h.membershipsCreate, delete: h.membershipsDelete },
}));
vi.mock("@/lib/database/plans", () => ({ PlansService: { getById: h.plansGetById } }));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: { getById: h.orgsGetById } }));
vi.mock("@/lib/billing/invoice-generator", () => ({ getTodayInOrgTimezone: h.getToday }));
vi.mock("@/lib/onboarding/orchestrate-onboarding", () => ({ orchestrateOnboarding: h.orchestrateOnboarding }));
vi.mock("@/lib/sponsorship/approve-request", () => ({
  approveSponsoredRequest: h.approveSponsoredRequest,
  SponsoredApprovalError: class SponsoredApprovalError extends Error {
    constructor(message: string, public status: number) {
      super(message);
      this.name = "SponsoredApprovalError";
    }
  },
}));

import { POST } from "../route";
import { SponsoredApprovalError } from "@/lib/sponsorship/approve-request";

const ORG = "org_1";
const APP_ID = "app_1";
const ADMIN = "admin_user_1";

function app(o: Record<string, unknown> = {}) {
  return {
    id: APP_ID,
    organizationId: ORG,
    status: "pending",
    kind: "returning",
    firstName: "Zaynab",
    middleName: null,
    lastName: "Quill",
    email: "zaynab@example.test",
    phone: "+15551230000",
    address: { street: "", city: "", state: "", zip: "" },
    spouseName: null,
    children: [],
    emergencyContact: { name: "N", phone: "+15551230000" },
    preferredLanguage: "en",
    smsOptedInAt: null,
    planId: "plan_1",
    billingFrequency: "monthly",
    paidMonths: 0,
    enrollmentFeeStatus: "unpaid",
    ...o,
  };
}

const sponsoredApp = (o: Record<string, unknown> = {}) =>
  app({ kind: "sponsored", email: null, sponsorMemberId: "sponsor_1", payerRelationship: "child", ...o });

function post() {
  return POST({} as Request, { params: Promise.resolve({ id: APP_ID }) }) as unknown as Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
}

function expectOldPathUntouched() {
  expect(h.membersGetByEmail).not.toHaveBeenCalled();
  expect(h.membersCreate).not.toHaveBeenCalled();
  expect(h.membershipsCreate).not.toHaveBeenCalled();
  expect(h.appsApprove).not.toHaveBeenCalled();
  expect(h.orchestrateOnboarding).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  h.getOrganizationId.mockResolvedValue(ORG);
  h.getUser.mockResolvedValue({ data: { user: { id: ADMIN } } });
  h.appsGetByIdWithPlan.mockResolvedValue(app());
  h.approveSponsoredRequest.mockResolvedValue({ memberId: "member_new", membershipId: "ms_new", warnings: [] });

  // The old path
  h.membersGetByEmail.mockResolvedValue(null);
  h.membersCreate.mockResolvedValue({ id: "member_new", firstName: "Zaynab" });
  h.membershipsCreate.mockResolvedValue({ id: "ms_new" });
  h.membersDelete.mockResolvedValue(undefined);
  h.membershipsDelete.mockResolvedValue(undefined);
  h.plansGetById.mockResolvedValue({ id: "plan_1", name: "Plan" });
  h.orgsGetById.mockResolvedValue({ id: ORG, timezone: "America/Los_Angeles" });
  h.getToday.mockReturnValue("2026-12-20");
  h.appsApprove.mockResolvedValue({ id: APP_ID });
  h.orchestrateOnboarding.mockResolvedValue({ welcomeEmailSent: true, errors: [] });

  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ===========================================================================
// A sponsor request
// ===========================================================================
describe("a sponsored application", () => {
  beforeEach(() => {
    h.appsGetByIdWithPlan.mockResolvedValue(sponsoredApp());
  });

  it("goes to approveSponsoredRequest with the organization, the application and the reviewer", async () => {
    const res = await post();

    expect(h.approveSponsoredRequest).toHaveBeenCalledTimes(1);
    expect(h.approveSponsoredRequest).toHaveBeenCalledWith({ organizationId: ORG, applicationId: APP_ID, reviewedBy: ADMIN });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      sponsored: { memberId: "member_new", membershipId: "ms_new", warnings: [] },
    });
  });

  it("never reaches the returning-member path", async () => {
    await post();

    expectOldPathUntouched();
  });

  it("is approved without an email address, which a sponsored request may not have", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(sponsoredApp({ email: null }));

    const res = await post();

    expect(res.status).toBe(200);
    expect(h.approveSponsoredRequest).toHaveBeenCalledTimes(1);
  });

  it("is not stopped by the old 'a member with this email exists' check", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(sponsoredApp({ email: "taken@example.test" }));
    h.membersGetByEmail.mockResolvedValue({ id: "someone" });

    const res = await post();

    expect(res.status).toBe(200);
    expect(h.membersGetByEmail).not.toHaveBeenCalled();
  });

  it("passes the warnings back for the admin", async () => {
    h.approveSponsoredRequest.mockResolvedValue({ memberId: "m", membershipId: "ms", warnings: ["The agreement email was not sent."] });

    const res = await post();

    expect((res.body.sponsored as { warnings: string[] }).warnings).toEqual(["The agreement email was not sent."]);
  });

  it.each([
    ["not found", 404],
    ["a bad request", 400],
    ["already processed", 409],
    ["not configured", 503],
  ])("passes a SponsoredApprovalError (%s) through with its own status and message", async (_label, status) => {
    h.approveSponsoredRequest.mockRejectedValue(new SponsoredApprovalError(`reason ${status}`, status));

    const res = await post();

    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error: `reason ${status}` });
    expectOldPathUntouched();
  });

  it("turns any other failure into a 500 with its message", async () => {
    h.approveSponsoredRequest.mockRejectedValue(new Error("members insert failed"));

    const res = await post();

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "members insert failed" });
    expectOldPathUntouched();
  });

  it("is refused when it is not pending, before any approval is attempted", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(sponsoredApp({ status: "approved" }));

    const res = await post();

    expect(res.status).toBe(409);
    expect(h.approveSponsoredRequest).not.toHaveBeenCalled();
  });

  it("is refused when it belongs to another organization, before any approval is attempted", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(sponsoredApp({ organizationId: "org_other" }));

    const res = await post();

    expect(res.status).toBe(403);
    expect(h.approveSponsoredRequest).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// Everything else still takes the old path
// ===========================================================================
describe.each(["returning", "new"])("a %s application", (kind) => {
  beforeEach(() => {
    h.appsGetByIdWithPlan.mockResolvedValue(app({ kind }));
  });

  it("is never sent to the sponsored approval", async () => {
    await post();

    expect(h.approveSponsoredRequest).not.toHaveBeenCalled();
  });

  it("creates the member and membership, approves, and runs onboarding, as before", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    expect(h.membersCreate).toHaveBeenCalledTimes(1);
    expect(h.membersCreate.mock.calls[0][0]).toMatchObject({ organizationId: ORG, firstName: "Zaynab", email: "zaynab@example.test" });
    expect(h.membershipsCreate.mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      memberId: "member_new",
      planId: "plan_1",
      status: "pending",
      billingFrequency: "monthly",
    });
    expect(h.appsApprove).toHaveBeenCalledWith(APP_ID, ADMIN, "member_new", "ms_new");
    expect(h.orchestrateOnboarding).toHaveBeenCalledTimes(1);
    expect(h.orchestrateOnboarding.mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      paymentMethod: "stripe",
      includeEnrollmentFee: true,
    });
    expect(res.body).toMatchObject({ success: true, member: { id: "member_new" }, membership: { id: "ms_new" } });
    expect(res.body.sponsored).toBeUndefined();
  });

  it("is refused with no email address", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(app({ kind, email: null }));

    const res = await post();

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no email/i);
    expectOldPathUntouched();
  });

  it("is refused when a member already has that email", async () => {
    h.membersGetByEmail.mockResolvedValue({ id: "someone" });

    const res = await post();

    expect(res.status).toBe(409);
    expect(h.membersCreate).not.toHaveBeenCalled();
  });

  it("rolls the member back when the membership cannot be created", async () => {
    h.membershipsCreate.mockRejectedValue(new Error("insert failed"));

    const res = await post();

    expect(res.status).toBe(500);
    expect(h.membersDelete).toHaveBeenCalledWith("member_new");
    expect(h.appsApprove).not.toHaveBeenCalled();
  });

  it("rolls both back and answers 409 when another admin got there first", async () => {
    h.appsApprove.mockResolvedValue(null);

    const res = await post();

    expect(res.status).toBe(409);
    expect(h.membershipsDelete).toHaveBeenCalledWith("ms_new");
    expect(h.membersDelete).toHaveBeenCalledWith("member_new");
    expect(h.orchestrateOnboarding).not.toHaveBeenCalled();
  });

  it("keeps the member when onboarding fails, and reports the error", async () => {
    h.orchestrateOnboarding.mockRejectedValue(new Error("stripe down"));

    const res = await post();

    expect(res.status).toBe(200);
    expect((res.body.onboarding as { errors: string[] }).errors).toEqual(["stripe down"]);
    expect(h.membersDelete).not.toHaveBeenCalled();
  });

  it("only charges an enrollment fee in onboarding when the fee is unpaid", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(app({ kind, enrollmentFeeStatus: "waived" }));

    await post();

    expect(h.orchestrateOnboarding.mock.calls[0][0].includeEnrollmentFee).toBe(false);
  });

  it("is 404 when the plan is gone", async () => {
    h.plansGetById.mockResolvedValue(null);

    expect((await post()).status).toBe(404);
    expect(h.membersCreate).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// The gate, for every kind
// ===========================================================================
describe("the gate", () => {
  it.each([
    ["User not authenticated", 401],
    ["User not linked to an organization", 403],
    ["boom", 401],
  ])("maps the auth failure '%s' to %i", async (message, status) => {
    h.getOrganizationId.mockRejectedValue(new Error(message));

    const res = await post();

    expect(res.status).toBe(status);
    expect(h.appsGetByIdWithPlan).not.toHaveBeenCalled();
  });

  it("401 when there is no logged-in user to record as the reviewer", async () => {
    h.getUser.mockResolvedValue({ data: { user: null } });
    h.appsGetByIdWithPlan.mockResolvedValue(sponsoredApp());

    const res = await post();

    expect(res.status).toBe(401);
    expect(h.approveSponsoredRequest).not.toHaveBeenCalled();
    expect(h.appsGetByIdWithPlan).not.toHaveBeenCalled();
  });

  it("404 when the application does not exist", async () => {
    h.appsGetByIdWithPlan.mockResolvedValue(null);

    const res = await post();

    expect(res.status).toBe(404);
    expect(h.approveSponsoredRequest).not.toHaveBeenCalled();
  });

  it.each([["returning"], ["sponsored"]])("403 when a %s application belongs to another organization", async (kind) => {
    h.appsGetByIdWithPlan.mockResolvedValue(app({ kind, organizationId: "org_other" }));

    const res = await post();

    expect(res.status).toBe(403);
    expectOldPathUntouched();
    expect(h.approveSponsoredRequest).not.toHaveBeenCalled();
  });

  it.each([["returning"], ["sponsored"]])("409 when a %s application was already processed", async (kind) => {
    h.appsGetByIdWithPlan.mockResolvedValue(app({ kind, status: "rejected" }));

    const res = await post();

    expect(res.status).toBe(409);
    expectOldPathUntouched();
    expect(h.approveSponsoredRequest).not.toHaveBeenCalled();
  });
});
