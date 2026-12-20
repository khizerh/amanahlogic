/**
 * startSponsoredAgreementSigning: a logged-in sponsor opens the agreement for a
 * member they pay for.
 *
 * The signing link that comes back is a credential, so the gate in front of it is
 * the thing under test. A link is issued only when ALL of these hold:
 *  - the caller is logged in (middleware headers present)
 *  - the membership exists, is in the caller's organization, and lists the caller
 *    as its payer
 *  - it is not the caller's own membership
 *  - it is not cancelled and not already signed
 * Every "no" about existence/ownership gets the same answer ("Membership not
 * found") so a sponsor cannot probe other people's memberships.
 *
 * Mocked: next/headers, the Supabase client factory, MembershipsService,
 * MembersService, issueAgreementSigningLink, and the imports of actions.ts that
 * would otherwise need Stripe or the network. Real: the action itself.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  headerValues: {} as Record<string, string>,
  createServiceRoleClient: vi.fn(),
  membershipsGetById: vi.fn(),
  membersGetById: vi.fn(),
  issueAgreementSigningLink: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("next/headers", () => ({
  headers: async () => ({ get: (name: string) => h.headerValues[name] ?? null }),
}));
vi.mock("@/lib/supabase/server", () => ({ createServiceRoleClient: h.createServiceRoleClient }));
vi.mock("@/lib/database/memberships", () => ({ MembershipsService: { getById: h.membershipsGetById } }));
vi.mock("@/lib/database/members", () => ({ MembersService: { getById: h.membersGetById } }));
vi.mock("@/lib/signing/issue-link", () => ({ issueAgreementSigningLink: h.issueAgreementSigningLink }));

// Imported by actions.ts for other actions; stubbed so nothing needs env or the network.
vi.mock("@/lib/database/member-portal", () => ({ MemberPortalService: {} }));
vi.mock("@/lib/stripe", () => ({
  isStripeConfigured: vi.fn(),
  createCustomerPortalSession: vi.fn(),
  isStripeConfigurationError: vi.fn(),
  isStripeResourceMissingError: vi.fn(),
}));
vi.mock("@/lib/billing/setup-link", () => ({
  createAutopaySetupLink: vi.fn(),
  SetupLinkError: class SetupLinkError extends Error {},
}));

import { startSponsoredAgreementSigning } from "../actions";
import type { Member, Membership } from "@/lib/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const ORG = "org_1";
const SPONSOR = "sponsor_1"; // logged in
const KID = "kid_1"; // the sponsored member
const MEMBERSHIP = "ms_kid";
const SERVICE_CLIENT = { name: "service-role" } as unknown as SupabaseClient;
const SIGN_PATH = "/sign/tok_123";

function membership(overrides: Partial<Membership> = {}): Membership {
  return {
    id: MEMBERSHIP,
    organizationId: ORG,
    memberId: KID,
    status: "pending",
    payerMemberId: SPONSOR,
    agreementSignedAt: null,
    ...overrides,
  } as Membership;
}

function sponsor(overrides: Partial<Member> = {}): Member {
  return { id: SPONSOR, organizationId: ORG, preferredLanguage: "en", ...overrides } as Member;
}

function loggedInAs(memberId: string | null, organizationId: string | null = ORG) {
  h.headerValues = {};
  if (memberId) h.headerValues["x-member-id"] = memberId;
  if (organizationId) h.headerValues["x-organization-id"] = organizationId;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});

  loggedInAs(SPONSOR);
  h.createServiceRoleClient.mockReturnValue(SERVICE_CLIENT);
  h.membershipsGetById.mockResolvedValue(membership());
  h.membersGetById.mockResolvedValue(sponsor());
  h.issueAgreementSigningLink.mockResolvedValue({ signPath: SIGN_PATH, signUrl: `https://app.example.test${SIGN_PATH}` });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Not logged in
// ---------------------------------------------------------------------------
describe("not logged in", () => {
  it("returns 'Not authenticated' when there is no x-member-id header", async () => {
    loggedInAs(null);

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual({ success: false, error: "Not authenticated" });
    expect(h.membershipsGetById).not.toHaveBeenCalled();
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });

  it("returns 'Not authenticated' when there is no x-organization-id header", async () => {
    loggedInAs(SPONSOR, null);

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual({ success: false, error: "Not authenticated" });
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The sponsor opens the agreement
// ---------------------------------------------------------------------------
describe("the sponsor of this membership", () => {
  it("gets the link's path, issued for the SPONSORED member with the sponsor as signer", async () => {
    h.membersGetById.mockResolvedValue(sponsor({ preferredLanguage: "fa" }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual({ success: true, url: SIGN_PATH });
    expect(h.membershipsGetById).toHaveBeenCalledWith(MEMBERSHIP, SERVICE_CLIENT);
    expect(h.membersGetById).toHaveBeenCalledWith(SPONSOR, SERVICE_CLIENT);
    expect(h.issueAgreementSigningLink).toHaveBeenCalledTimes(1);
    expect(h.issueAgreementSigningLink.mock.calls[0][0]).toEqual({
      organizationId: ORG,
      membershipId: MEMBERSHIP,
      memberId: KID, // the agreement is the kid's...
      signerMemberId: SPONSOR, // ...the link is the sponsor's
      language: "fa", // the sponsor reads it in their own language
      alignTemplateToLanguage: true,
      client: SERVICE_CLIENT,
    });
  });

  it.each(["en", "fa"] as const)("issues the link in the sponsor's preferred language (%s)", async (language) => {
    h.membersGetById.mockResolvedValue(sponsor({ preferredLanguage: language }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result.success).toBe(true);
    expect(h.issueAgreementSigningLink.mock.calls[0][0].language).toBe(language);
  });

  it("works in whichever organization the login headers name", async () => {
    loggedInAs(SPONSOR, "org_other");
    h.membershipsGetById.mockResolvedValue(membership({ organizationId: "org_other" }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual({ success: true, url: SIGN_PATH });
    expect(h.issueAgreementSigningLink.mock.calls[0][0].organizationId).toBe("org_other");
  });
});

// ---------------------------------------------------------------------------
// Everyone else gets "Membership not found"
// ---------------------------------------------------------------------------
describe("a caller who is not allowed", () => {
  const NOT_FOUND = { success: false, error: "Membership not found" };

  it.each([
    ["someone else", "other_payer"],
    ["nobody", null],
  ])("is refused when the membership's payer is %s", async (_label, payer) => {
    h.membershipsGetById.mockResolvedValue(membership({ payerMemberId: payer }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual(NOT_FOUND);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });

  it("is refused when the membership belongs to a different organization than the login", async () => {
    h.membershipsGetById.mockResolvedValue(membership({ organizationId: "org_2" }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual(NOT_FOUND);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });

  it("is refused for their own membership, even when they are listed as their own payer", async () => {
    h.membershipsGetById.mockResolvedValue(membership({ memberId: SPONSOR, payerMemberId: SPONSOR }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual(NOT_FOUND);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });

  it("gets the same answer when the membership does not exist", async () => {
    h.membershipsGetById.mockResolvedValue(null);

    const result = await startSponsoredAgreementSigning("ms_nope");

    expect(result).toEqual(NOT_FOUND);
    expect(h.membershipsGetById).toHaveBeenCalledWith("ms_nope", SERVICE_CLIENT);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });

  it.each([["empty string", ""], ["a non-string", 42 as unknown as string]])(
    "is refused without a lookup when the membership id is %s",
    async (_label, id) => {
      const result = await startSponsoredAgreementSigning(id);

      expect(result).toEqual(NOT_FOUND);
      expect(h.membershipsGetById).not.toHaveBeenCalled();
      expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
    }
  );
});

// ---------------------------------------------------------------------------
// Their membership, but nothing to sign
// ---------------------------------------------------------------------------
describe("a sponsor of a membership that cannot be signed", () => {
  it("is told a cancelled membership is cancelled", async () => {
    h.membershipsGetById.mockResolvedValue(membership({ status: "cancelled" }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result.success).toBe(false);
    expect(result.url).toBeUndefined();
    expect(result.error).toMatch(/cancelled/i);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });

  it("is told an already-signed agreement is already signed", async () => {
    h.membershipsGetById.mockResolvedValue(membership({ agreementSignedAt: "2026-12-01T10:00:00Z" }));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result.success).toBe(false);
    expect(result.url).toBeUndefined();
    expect(result.error).toMatch(/already been signed/i);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });

  it("is told 'Not authenticated' when their own member record has disappeared", async () => {
    h.membersGetById.mockResolvedValue(null);

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result).toEqual({ success: false, error: "Not authenticated" });
    expect(h.membersGetById).toHaveBeenCalledWith(SPONSOR, SERVICE_CLIENT);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------
describe("when issuing the link fails", () => {
  it("returns a generic failure instead of throwing, without leaking the cause", async () => {
    h.issueAgreementSigningLink.mockRejectedValue(new Error('relation "agreement_signing_links" does not exist'));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result.success).toBe(false);
    expect(result.url).toBeUndefined();
    expect(result.error).toEqual(expect.any(String));
    expect(result.error).not.toMatch(/agreement_signing_links|relation/);
    expect(h.issueAgreementSigningLink).toHaveBeenCalledTimes(1);
  });

  it("returns a generic failure when the membership lookup itself throws", async () => {
    h.membershipsGetById.mockRejectedValue(new Error("connection reset"));

    const result = await startSponsoredAgreementSigning(MEMBERSHIP);

    expect(result.success).toBe(false);
    expect(result.error).not.toMatch(/connection reset/);
    expect(h.issueAgreementSigningLink).not.toHaveBeenCalled();
  });
});
