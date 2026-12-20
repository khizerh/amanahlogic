/**
 * POST /api/agreements/sign: who may sign, and what gets written when they do.
 *
 * The endpoint is public (the signer has no login), so the link is the only
 * credential. Rules pinned here:
 *  - a member's own link signs for the member: no sponsor recorded, no "on behalf of"
 *  - a sponsor's link signs for the member the sponsor pays for: the stored agreement
 *    names the sponsor (signedByMemberId) and the stamped PDF names the MEMBER
 *    the agreement is for - but only while that sponsor is still the member's payer
 *  - a signed agreement is never stamped or written a second time
 *  - a member already on auto-pay gets no offline-payment onboarding invite
 *  - membership goes pending -> current only once the fee is settled AND a real payment exists
 *
 * Mocked: the database services, Supabase client factory, storage, PDF stamping,
 * next/headers and next/server. Real: the route and signature payload validation.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  headerValues: {} as Record<string, string>,
  createServiceRoleClient: vi.fn(),
  getActiveByToken: vi.fn(),
  markUsed: vi.fn(),
  agreementsGetById: vi.fn(),
  agreementsSign: vi.fn(),
  membershipsGetById: vi.fn(),
  membershipsUpdate: vi.fn(),
  membersGetById: vi.fn(),
  plansGetById: vi.fn(),
  invitesGetActiveForMembership: vi.fn(),
  invitesCreate: vi.fn(),
  uploadSignedPdf: vi.fn(),
  uploadSignatureImage: vi.fn(),
  stampAgreementPdf: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  headers: async () => ({ get: (name: string) => h.headerValues[name] ?? null }),
}));
vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status || 200 }),
  },
}));

vi.mock("@/lib/supabase/server", () => ({ createServiceRoleClient: h.createServiceRoleClient }));
vi.mock("@/lib/database/agreement-links", () => ({
  AgreementSigningLinksService: { getActiveByToken: h.getActiveByToken, markUsed: h.markUsed },
}));
vi.mock("@/lib/database/agreements", () => ({
  AgreementsService: { getById: h.agreementsGetById, sign: h.agreementsSign },
}));
vi.mock("@/lib/database/memberships", () => ({
  MembershipsService: { getById: h.membershipsGetById, update: h.membershipsUpdate },
}));
vi.mock("@/lib/database/members", () => ({ MembersService: { getById: h.membersGetById } }));
vi.mock("@/lib/database/plans", () => ({ PlansService: { getById: h.plansGetById } }));
vi.mock("@/lib/database/onboarding-invites", () => ({
  OnboardingInvitesService: { getActiveForMembership: h.invitesGetActiveForMembership, create: h.invitesCreate },
}));
vi.mock("@/lib/signing/storage", () => ({
  uploadSignedPdf: h.uploadSignedPdf,
  uploadSignatureImage: h.uploadSignatureImage,
}));
vi.mock("@/lib/signing/stamp-pdf", () => ({ stampAgreementPdf: h.stampAgreementPdf }));

import { POST } from "../route";
import type { AgreementSigningLink } from "@/lib/database/agreement-links";
import type { Agreement, Member, Membership, Plan } from "@/lib/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const ORG = "org_1";
const MEMBERSHIP = "ms_1";
const MEMBER = "member_1"; // the person the agreement is for
const PAYER = "payer_1"; // their sponsor
const SERVICE_CLIENT = { name: "service-role" } as unknown as SupabaseClient;
const TOKEN = "tok_abc";
const PDF_URL = "https://files.example.test/signed.pdf";

const PAYLOAD = {
  token: TOKEN,
  signedName: "Hamid Sponsor",
  signatureDataUrl: "data:image/png;base64,AAAA",
  consentChecked: true,
  language: "en",
};

function link(overrides: Partial<AgreementSigningLink> = {}): AgreementSigningLink {
  return {
    id: "link_1",
    agreementId: "ag_1",
    token: TOKEN,
    expiresAt: "2099-12-31T23:59:59Z",
    usedAt: null,
    createdAt: "2026-12-20T00:00:00Z",
    signerMemberId: null,
    ...overrides,
  };
}

function agreement(overrides: Partial<Agreement> = {}): Agreement {
  return {
    id: "ag_1",
    organizationId: ORG,
    membershipId: MEMBERSHIP,
    memberId: MEMBER,
    templateVersion: "v1-en",
    pdfUrl: null,
    signatureImageUrl: null,
    signedName: null,
    signedByMemberId: null,
    ipAddress: null,
    userAgent: null,
    consentChecked: false,
    sentAt: "2026-12-20T00:00:00Z",
    signedAt: null,
    createdAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function membership(overrides: Partial<Membership> = {}): Membership {
  return {
    id: MEMBERSHIP,
    organizationId: ORG,
    memberId: MEMBER,
    planId: "plan_1",
    status: "pending",
    billingFrequency: "monthly",
    billingAnniversaryDay: 1,
    paidMonths: 0,
    enrollmentFeeStatus: "unpaid",
    joinDate: null,
    lastPaymentDate: null,
    nextPaymentDue: null,
    eligibleDate: null,
    cancelledDate: null,
    agreementSignedAt: null,
    agreementId: null,
    autoPayEnabled: false,
    stripeSubscriptionId: null,
    stripeCustomerId: null,
    subscriptionStatus: null,
    paymentMethod: null,
    payerMemberId: null,
    payerRelationship: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function member(overrides: Partial<Member> = {}): Member {
  return {
    id: MEMBER,
    organizationId: ORG,
    firstName: "Zia",
    middleName: null,
    lastName: "Karimi",
    email: null,
    ...overrides,
  } as Member;
}

const PLAN = { id: "plan_1", enrollmentFee: 500, pricing: { monthly: 30, biannual: 170, annual: 330 } } as unknown as Plan;

type Res = { status: number; body: Record<string, unknown> };
function post(overrides: Record<string, unknown> = {}): Promise<Res> {
  const body = { ...PAYLOAD, ...overrides };
  return POST({ json: () => Promise.resolve(body) } as unknown as Request) as unknown as Promise<Res>;
}

/** Everything the route stores. A rejected signing must leave all of it untouched. */
function expectNothingPersisted() {
  expect(h.uploadSignedPdf).not.toHaveBeenCalled();
  expect(h.uploadSignatureImage).not.toHaveBeenCalled();
  expect(h.agreementsSign).not.toHaveBeenCalled();
  expect(h.membershipsUpdate).not.toHaveBeenCalled();
  expect(h.markUsed).not.toHaveBeenCalled();
  expect(h.invitesCreate).not.toHaveBeenCalled();
}

/** Rejected before any work started: not even the PDF was stamped. */
function expectNothingWritten() {
  expect(h.stampAgreementPdf).not.toHaveBeenCalled();
  expectNothingPersisted();
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.headerValues = { "x-forwarded-for": "203.0.113.9, 10.0.0.1" };

  h.createServiceRoleClient.mockReturnValue(SERVICE_CLIENT);
  h.getActiveByToken.mockResolvedValue(link());
  h.markUsed.mockResolvedValue(undefined);
  h.agreementsGetById.mockResolvedValue(agreement());
  h.agreementsSign.mockResolvedValue(agreement({ signedAt: "2026-12-20T20:00:00Z" }));
  h.membershipsGetById.mockResolvedValue(membership());
  h.membershipsUpdate.mockResolvedValue(membership());
  h.membersGetById.mockImplementation(async (id: string) => (id === MEMBER ? member() : null));
  h.plansGetById.mockResolvedValue(PLAN);
  h.invitesGetActiveForMembership.mockResolvedValue(null);
  h.invitesCreate.mockResolvedValue({});
  h.uploadSignedPdf.mockResolvedValue({ url: PDF_URL, hash: "sha256-abc" });
  h.uploadSignatureImage.mockResolvedValue("https://files.example.test/sig.png");
  h.stampAgreementPdf.mockResolvedValue(new Uint8Array([1, 2, 3]));
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The member signs for themselves
// ---------------------------------------------------------------------------
describe("member's own link", () => {
  it("records no sponsor and stamps no 'on behalf of'", async () => {
    h.getActiveByToken.mockResolvedValue(link({ signerMemberId: null }));

    const res = await post();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, pdfUrl: PDF_URL, pdfHash: "sha256-abc" });

    expect(h.agreementsSign).toHaveBeenCalledTimes(1);
    expect(h.agreementsSign.mock.calls[0][0]).toMatchObject({
      agreementId: "ag_1",
      signedName: "Hamid Sponsor",
      signedByMemberId: null,
    });
    expect(h.stampAgreementPdf).toHaveBeenCalledTimes(1);
    expect(h.stampAgreementPdf.mock.calls[0][0].onBehalfOfName).toBeUndefined();
    // Nobody to look up: the signer IS the member.
    expect(h.membersGetById).not.toHaveBeenCalled();
  });

  it("treats a link whose signer is the agreement's own member as the member signing", async () => {
    h.getActiveByToken.mockResolvedValue(link({ signerMemberId: MEMBER }));

    const res = await post();

    expect(res.status).toBe(200);
    expect(h.agreementsSign.mock.calls[0][0].signedByMemberId).toBeNull();
    expect(h.stampAgreementPdf.mock.calls[0][0].onBehalfOfName).toBeUndefined();
  });

  it("stamps the signed name and server-captured IP, and uses the service-role client", async () => {
    const res = await post({ ipAddress: "1.2.3.4" }); // a client-supplied IP is ignored

    expect(res.status).toBe(200);
    expect(h.stampAgreementPdf.mock.calls[0][0]).toMatchObject({
      member: { id: MEMBER, name: "Hamid Sponsor" },
      ipAddress: "203.0.113.9",
      consentChecked: true,
      language: "en",
    });
    expect(h.agreementsSign.mock.calls[0][1]).toBe(SERVICE_CLIENT);
    expect(h.markUsed).toHaveBeenCalledWith("link_1", SERVICE_CLIENT);
  });
});

// ---------------------------------------------------------------------------
// A sponsor signs for the member they pay for
// ---------------------------------------------------------------------------
describe("sponsor's link", () => {
  beforeEach(() => {
    h.getActiveByToken.mockResolvedValue(link({ signerMemberId: PAYER }));
    h.membershipsGetById.mockResolvedValue(membership({ payerMemberId: PAYER }));
    // The sponsor is deliberately present too, so a wrong lookup would show up as a wrong name.
    h.membersGetById.mockImplementation(async (id: string) =>
      id === MEMBER
        ? member({ firstName: "Zia", middleName: null, lastName: "Karimi" })
        : id === PAYER
          ? member({ id: PAYER, firstName: "Hamid", lastName: "Sponsor" })
          : null
    );
  });

  it("records the sponsor on the agreement, stamps the MEMBER's name, updates the membership, and uses up the link", async () => {
    const res = await post();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, pdfUrl: PDF_URL, pdfHash: "sha256-abc" });

    expect(h.agreementsSign).toHaveBeenCalledTimes(1);
    expect(h.agreementsSign.mock.calls[0][0]).toMatchObject({
      agreementId: "ag_1",
      signedByMemberId: PAYER,
      pdfUrl: PDF_URL,
    });

    expect(h.membersGetById).toHaveBeenCalledWith(MEMBER, SERVICE_CLIENT);
    expect(h.stampAgreementPdf).toHaveBeenCalledTimes(1);
    expect(h.stampAgreementPdf.mock.calls[0][0].onBehalfOfName).toBe("Zia Karimi");
    // The person signing is whoever typed their name; the person it is for is the member.
    expect(h.stampAgreementPdf.mock.calls[0][0].member).toEqual({ id: MEMBER, name: "Hamid Sponsor" });

    expect(h.membershipsUpdate).toHaveBeenCalledTimes(1);
    expect(h.membershipsUpdate.mock.calls[0][0]).toMatchObject({
      id: MEMBERSHIP,
      agreementSignedAt: expect.any(String),
    });
    expect(h.markUsed).toHaveBeenCalledWith("link_1", SERVICE_CLIENT);
  });

  it("writes the member's middle name into 'on behalf of' when they have one", async () => {
    h.membersGetById.mockImplementation(async (id: string) =>
      id === MEMBER ? member({ firstName: "Zia", middleName: "Ul", lastName: "Karimi" }) : null
    );

    const res = await post();

    expect(res.status).toBe(200);
    expect(h.stampAgreementPdf.mock.calls[0][0].onBehalfOfName).toBe("Zia Ul Karimi");
  });

  it("leaves the agreement unsigned and the link usable when the PDF cannot be stamped", async () => {
    h.stampAgreementPdf.mockRejectedValue(new Error("bad png"));

    const res = await post();

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/Failed to stamp PDF/);
    expect(h.stampAgreementPdf).toHaveBeenCalledTimes(1);
    expectNothingPersisted();
  });

  it.each([
    ["someone else", "other_payer"],
    ["nobody", null],
  ])("is refused with 403 when the member's payer is now %s", async (_label, currentPayer) => {
    h.membershipsGetById.mockResolvedValue(membership({ payerMemberId: currentPayer }));

    const res = await post();

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/no longer valid/i);
    expectNothingWritten();
  });

  it("is refused with 404 (and nothing is written) when the member being signed for no longer exists", async () => {
    h.membersGetById.mockResolvedValue(null);

    const res = await post();

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Member not found");
    expectNothingWritten();
  });
});

// ---------------------------------------------------------------------------
// Rejections that must write nothing
// ---------------------------------------------------------------------------
describe("rejected requests", () => {
  it("409s when the agreement is already signed", async () => {
    h.agreementsGetById.mockResolvedValue(agreement({ signedAt: "2026-12-19T10:00:00Z" }));

    const res = await post();

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already been signed/i);
    expectNothingWritten();
  });

  it("409s a sponsor's link too once the member has signed (whoever signs first settles it)", async () => {
    h.getActiveByToken.mockResolvedValue(link({ signerMemberId: PAYER }));
    h.membershipsGetById.mockResolvedValue(membership({ payerMemberId: PAYER }));
    h.agreementsGetById.mockResolvedValue(agreement({ signedAt: "2026-12-19T10:00:00Z" }));

    const res = await post();

    expect(res.status).toBe(409);
    expectNothingWritten();
  });

  it("400s an invalid or expired token without looking anything else up", async () => {
    h.getActiveByToken.mockResolvedValue(null);

    const res = await post();

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid or expired link");
    expect(h.getActiveByToken).toHaveBeenCalledWith(TOKEN);
    expect(h.agreementsGetById).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it.each([
    ["no token", { token: "" }, "Missing token"],
    ["a one-letter name", { signedName: "A" }, "Signed name is required"],
    ["a signature that is not an image", { signatureDataUrl: "javascript:alert(1)" }, "Signature image is required"],
  ])("400s a payload with %s before touching the link", async (_label, override, error) => {
    const res = await post(override);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe(error);
    expect(h.getActiveByToken).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("404s when the agreement behind the link is gone", async () => {
    h.agreementsGetById.mockResolvedValue(null);

    const res = await post();

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Agreement not found");
    expectNothingWritten();
  });

  it("404s when the membership behind the agreement is gone", async () => {
    h.membershipsGetById.mockResolvedValue(null);

    const res = await post();

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Membership not found");
    expectNothingWritten();
  });
});

// ---------------------------------------------------------------------------
// Onboarding invite
// ---------------------------------------------------------------------------
describe("onboarding invite", () => {
  it("is NOT created for a member already on auto-pay (their payer's card is charged; no offline payment to wait for)", async () => {
    h.membershipsGetById.mockResolvedValue(membership({ autoPayEnabled: true, payerMemberId: PAYER }));
    h.getActiveByToken.mockResolvedValue(link({ signerMemberId: PAYER }));

    const res = await post();

    expect(res.status).toBe(200);
    expect(h.invitesGetActiveForMembership).toHaveBeenCalledWith(MEMBERSHIP, SERVICE_CLIENT);
    expect(h.invitesCreate).not.toHaveBeenCalled();
  });

  it("IS created, as a manual payment, for a member not on auto-pay who has none yet", async () => {
    h.membershipsGetById.mockResolvedValue(membership({ autoPayEnabled: false }));

    const res = await post();

    expect(res.status).toBe(200);
    expect(h.invitesCreate).toHaveBeenCalledTimes(1);
    expect(h.invitesCreate.mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      membershipId: MEMBERSHIP,
      memberId: MEMBER, // the member, not whoever signed
      paymentMethod: "manual",
      duesAmount: 30,
      enrollmentFeeAmount: 500,
      includesEnrollmentFee: true,
    });
  });

  it("is not duplicated when the membership already has one", async () => {
    h.membershipsGetById.mockResolvedValue(membership({ autoPayEnabled: false }));
    h.invitesGetActiveForMembership.mockResolvedValue({ id: "invite_1", status: "pending" });

    const res = await post();

    expect(res.status).toBe(200);
    expect(h.invitesGetActiveForMembership).toHaveBeenCalledTimes(1);
    expect(h.invitesCreate).not.toHaveBeenCalled();
  });

  it("failing to create one does not fail the signing", async () => {
    h.invitesCreate.mockRejectedValue(new Error("invite table down"));

    const res = await post();

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.agreementsSign).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// pending -> current
// ---------------------------------------------------------------------------
describe("membership status after signing", () => {
  it.each(["paid", "waived"] as const)(
    "moves pending -> current (and sets joinDate) when the enrollment fee is %s and a payment exists",
    async (enrollmentFeeStatus) => {
      h.membershipsGetById.mockResolvedValue(
        membership({ status: "pending", enrollmentFeeStatus, lastPaymentDate: "2026-12-01" })
      );

      const res = await post();

      expect(res.status).toBe(200);
      const update = h.membershipsUpdate.mock.calls[0][0];
      expect(update).toMatchObject({ id: MEMBERSHIP, status: "current" });
      expect(update.joinDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  );

  it("stays pending (no status in the update) when no payment has been made yet", async () => {
    h.membershipsGetById.mockResolvedValue(
      membership({ status: "pending", enrollmentFeeStatus: "paid", lastPaymentDate: null })
    );

    const res = await post();

    expect(res.status).toBe(200);
    const update = h.membershipsUpdate.mock.calls[0][0];
    expect(update.agreementSignedAt).toEqual(expect.any(String));
    expect(update).not.toHaveProperty("status");
    expect(update).not.toHaveProperty("joinDate");
  });

  it("stays pending when the enrollment fee is still unpaid, even with a payment on file", async () => {
    h.membershipsGetById.mockResolvedValue(
      membership({ status: "pending", enrollmentFeeStatus: "unpaid", lastPaymentDate: "2026-12-01" })
    );

    const res = await post();

    expect(res.status).toBe(200);
    const update = h.membershipsUpdate.mock.calls[0][0];
    expect(update.agreementSignedAt).toEqual(expect.any(String));
    expect(update).not.toHaveProperty("status");
  });

  it.each(["current", "lapsed"] as const)("does not touch the status of a %s membership", async (status) => {
    h.membershipsGetById.mockResolvedValue(
      membership({ status, enrollmentFeeStatus: "paid", lastPaymentDate: "2026-12-01" })
    );

    const res = await post();

    expect(res.status).toBe(200);
    const update = h.membershipsUpdate.mock.calls[0][0];
    expect(update.agreementSignedAt).toEqual(expect.any(String));
    expect(update).not.toHaveProperty("status");
  });
});
