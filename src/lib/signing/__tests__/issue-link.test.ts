/**
 * issueAgreementSigningLink: the one place a signing link is minted.
 *
 * Rules pinned here:
 *  - one unsigned agreement per member: reused, never duplicated
 *  - only the newest link works (older ones are invalidated BEFORE the new one exists)
 *  - a link issued to a sponsor carries the sponsor's id; a member's link carries null
 *  - the template version comes from the active template for the language, with a
 *    documented fallback chain; an existing unsigned agreement is only re-pointed
 *    when the caller asks for it (sponsors read in their own language)
 *
 * Mocked: the three database services. Real: issue-link.ts itself (and randomUUID).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const h = vi.hoisted(() => ({
  getActiveByLanguage: vi.fn(),
  getUnsignedByMember: vi.fn(),
  createAgreement: vi.fn(),
  updateTemplateVersion: vi.fn(),
  invalidateByAgreementId: vi.fn(),
  createLink: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/database/agreement-templates", () => ({
  AgreementTemplatesService: { getActiveByLanguage: h.getActiveByLanguage },
}));
vi.mock("@/lib/database/agreements", () => ({
  AgreementsService: {
    getUnsignedByMember: h.getUnsignedByMember,
    create: h.createAgreement,
    updateTemplateVersion: h.updateTemplateVersion,
  },
}));
vi.mock("@/lib/database/agreement-links", () => ({
  AgreementSigningLinksService: {
    invalidateByAgreementId: h.invalidateByAgreementId,
    create: h.createLink,
  },
}));

import { issueAgreementSigningLink, appBaseUrl, SIGNING_LINK_NEVER_EXPIRES } from "../issue-link";
import type { Agreement, AgreementTemplate } from "@/lib/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const ORG = "org_1";
const MEMBERSHIP = "ms_1";
const MEMBER = "member_1";
const SPONSOR = "sponsor_1";
const APP_URL = "https://app.example.test";

function agreement(overrides: Partial<Agreement> = {}): Agreement {
  return {
    id: "ag_existing",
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
    sentAt: "2026-12-01T00:00:00Z",
    signedAt: null,
    createdAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function template(version: string, language: "en" | "fa" = "en"): AgreementTemplate {
  return { id: `tpl_${version}`, organizationId: ORG, language, version, isActive: true } as AgreementTemplate;
}

function issue(overrides: Partial<Parameters<typeof issueAgreementSigningLink>[0]> = {}) {
  return issueAgreementSigningLink({
    organizationId: ORG,
    membershipId: MEMBERSHIP,
    memberId: MEMBER,
    language: "en",
    ...overrides,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NEXT_PUBLIC_APP_URL", APP_URL);

  h.getActiveByLanguage.mockResolvedValue(template("v2-en"));
  h.getUnsignedByMember.mockResolvedValue(null);
  h.createAgreement.mockImplementation(async (input: { templateVersion: string }) =>
    agreement({ id: "ag_new", templateVersion: input.templateVersion })
  );
  h.updateTemplateVersion.mockResolvedValue(undefined);
  h.invalidateByAgreementId.mockResolvedValue(undefined);
  h.createLink.mockResolvedValue({});
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Agreement: create or reuse
// ---------------------------------------------------------------------------
describe("which agreement the link is for", () => {
  it("creates an agreement on the active template for the language when none is unsigned", async () => {
    h.getActiveByLanguage.mockResolvedValue(template("v7-fa", "fa"));

    const result = await issue({ language: "fa" });

    expect(h.getActiveByLanguage).toHaveBeenCalledWith(ORG, "fa", undefined);
    expect(h.createAgreement).toHaveBeenCalledTimes(1);
    expect(h.createAgreement.mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      membershipId: MEMBERSHIP,
      memberId: MEMBER,
      templateVersion: "v7-fa",
    });
    expect(h.createAgreement.mock.calls[0][0].sentAt).toEqual(expect.any(String));

    // The link points at the new agreement, and is not issued to anyone in particular.
    expect(result.agreement.id).toBe("ag_new");
    expect(h.createLink).toHaveBeenCalledTimes(1);
    expect(h.createLink.mock.calls[0][0]).toMatchObject({ agreementId: "ag_new", signerMemberId: null });
  });

  it("reuses the unsigned agreement that already exists instead of creating a second one", async () => {
    h.getUnsignedByMember.mockResolvedValue(agreement({ id: "ag_existing" }));

    const result = await issue();

    expect(h.getUnsignedByMember).toHaveBeenCalledWith(MEMBER, ORG, undefined);
    expect(result.agreement.id).toBe("ag_existing");
    expect(h.createLink.mock.calls[0][0]).toMatchObject({ agreementId: "ag_existing" });
    expect(h.createAgreement).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Links: invalidate, then create
// ---------------------------------------------------------------------------
describe("the signing link", () => {
  it("invalidates older links for the agreement BEFORE the new link is created", async () => {
    h.getUnsignedByMember.mockResolvedValue(agreement({ id: "ag_existing" }));

    await issue();

    expect(h.invalidateByAgreementId).toHaveBeenCalledTimes(1);
    expect(h.invalidateByAgreementId.mock.calls[0][0]).toBe("ag_existing");
    expect(h.createLink).toHaveBeenCalledTimes(1);
    expect(h.invalidateByAgreementId.mock.invocationCallOrder[0]).toBeLessThan(
      h.createLink.mock.invocationCallOrder[0]
    );
  });

  it("issues the link to the sponsor when signerMemberId is given", async () => {
    await issue({ signerMemberId: SPONSOR });

    expect(h.createLink).toHaveBeenCalledTimes(1);
    expect(h.createLink.mock.calls[0][0]).toMatchObject({ agreementId: "ag_new", signerMemberId: SPONSOR });
  });

  it.each([undefined, null])("issues the link to nobody in particular when signerMemberId is %s", async (signer) => {
    await issue({ signerMemberId: signer });

    expect(h.createLink).toHaveBeenCalledTimes(1);
    expect(h.createLink.mock.calls[0][0].signerMemberId).toBeNull();
  });

  it("never expires, and says so in the link it stores and returns", async () => {
    const result = await issue();

    expect(h.createLink.mock.calls[0][0].expiresAt).toBe(SIGNING_LINK_NEVER_EXPIRES);
    expect(result.expiresAt).toBe(SIGNING_LINK_NEVER_EXPIRES);
  });

  it("threads the caller's Supabase client through every database call", async () => {
    const client = { name: "service-role" } as unknown as SupabaseClient;
    h.getUnsignedByMember.mockResolvedValue(agreement({ templateVersion: "v1-en" }));

    await issue({ client, alignTemplateToLanguage: true });

    expect(h.getActiveByLanguage).toHaveBeenCalledWith(ORG, "en", client);
    expect(h.getUnsignedByMember).toHaveBeenCalledWith(MEMBER, ORG, client);
    expect(h.updateTemplateVersion).toHaveBeenCalledWith("ag_existing", "v2-en", client);
    expect(h.invalidateByAgreementId).toHaveBeenCalledWith("ag_existing", client);
    expect(h.createLink.mock.calls[0][1]).toBe(client);
  });
});

// ---------------------------------------------------------------------------
// Template alignment
// ---------------------------------------------------------------------------
describe("alignTemplateToLanguage", () => {
  it("re-points an unsigned agreement on a stale template to the active version", async () => {
    h.getActiveByLanguage.mockResolvedValue(template("v9-fa", "fa"));
    h.getUnsignedByMember.mockResolvedValue(agreement({ id: "ag_existing", templateVersion: "v2-en" }));

    const result = await issue({ language: "fa", alignTemplateToLanguage: true });

    expect(h.updateTemplateVersion).toHaveBeenCalledTimes(1);
    expect(h.updateTemplateVersion).toHaveBeenCalledWith("ag_existing", "v9-fa", undefined);
    expect(result.agreement.templateVersion).toBe("v9-fa");
    expect(result.agreement.id).toBe("ag_existing");
    expect(h.createAgreement).not.toHaveBeenCalled();
  });

  it.each([
    ["false", { alignTemplateToLanguage: false }],
    ["omitted", {}],
  ])("leaves the existing agreement's template alone when it is %s", async (_label, extra) => {
    h.getActiveByLanguage.mockResolvedValue(template("v9-fa", "fa"));
    h.getUnsignedByMember.mockResolvedValue(agreement({ id: "ag_existing", templateVersion: "v2-en" }));

    const result = await issue({ language: "fa", ...extra });

    expect(result.agreement.templateVersion).toBe("v2-en");
    expect(h.createLink.mock.calls[0][0]).toMatchObject({ agreementId: "ag_existing" });
    expect(h.updateTemplateVersion).not.toHaveBeenCalled();
  });

  it("does not touch an agreement that is already on the active version", async () => {
    h.getUnsignedByMember.mockResolvedValue(agreement({ id: "ag_existing", templateVersion: "v2-en" }));

    const result = await issue({ alignTemplateToLanguage: true });

    expect(result.agreement.templateVersion).toBe("v2-en");
    expect(h.createLink).toHaveBeenCalledTimes(1);
    expect(h.updateTemplateVersion).not.toHaveBeenCalled();
  });

  it("does not move an existing agreement when the organization has no active template to move it to", async () => {
    h.getActiveByLanguage.mockResolvedValue(null);
    h.getUnsignedByMember.mockResolvedValue(agreement({ id: "ag_existing", templateVersion: "v2-en" }));

    const result = await issue({ alignTemplateToLanguage: true, fallbackTemplateVersion: "v5-custom" });

    expect(result.agreement.templateVersion).toBe("v2-en");
    expect(h.createLink.mock.calls[0][0]).toMatchObject({ agreementId: "ag_existing" });
    expect(h.updateTemplateVersion).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Template fallback chain (only matters when an agreement is created)
// ---------------------------------------------------------------------------
describe("when the organization has no active template for the language", () => {
  beforeEach(() => {
    h.getActiveByLanguage.mockResolvedValue(null);
  });

  it("uses fallbackTemplateVersion when given", async () => {
    const result = await issue({ language: "fa", fallbackTemplateVersion: "v4-legacy" });

    expect(h.createAgreement.mock.calls[0][0].templateVersion).toBe("v4-legacy");
    expect(result.agreement.templateVersion).toBe("v4-legacy");
  });

  it.each([
    ["en", "v1-en"],
    ["fa", "v1-fa"],
  ] as const)("falls back to v1 for the language (%s -> %s) when no fallback is given", async (language, expected) => {
    const result = await issue({ language });

    expect(h.createAgreement.mock.calls[0][0].templateVersion).toBe(expected);
    expect(result.agreement.templateVersion).toBe(expected);
  });

  it("prefers the active template over the fallback when there is one", async () => {
    h.getActiveByLanguage.mockResolvedValue(template("v8-en"));

    const result = await issue({ fallbackTemplateVersion: "v4-legacy" });

    expect(h.createAgreement.mock.calls[0][0].templateVersion).toBe("v8-en");
    expect(result.agreement.templateVersion).toBe("v8-en");
  });
});

// ---------------------------------------------------------------------------
// What comes back
// ---------------------------------------------------------------------------
describe("the returned link", () => {
  it("has a site-relative signPath and an absolute signUrl built from the app URL, both ending in the stored token", async () => {
    const result = await issue();

    const storedToken = h.createLink.mock.calls[0][0].token as string;
    expect(storedToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.token).toBe(storedToken);
    expect(result.signPath).toBe(`/sign/${storedToken}`);
    expect(result.signUrl).toBe(`${APP_URL}/sign/${storedToken}`);
  });

  it("mints a different token every time", async () => {
    const first = await issue();
    const second = await issue();

    expect(first.token).not.toBe(second.token);
    expect(first.signUrl).not.toBe(second.signUrl);
    expect(h.createLink.mock.calls[0][0].token).not.toBe(h.createLink.mock.calls[1][0].token);
  });
});

describe("appBaseUrl", () => {
  it("prefers NEXT_PUBLIC_APP_URL, then NEXT_PUBLIC_BASE_URL, then localhost", () => {
    expect(appBaseUrl()).toBe(APP_URL);

    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "https://base.example.test");
    expect(appBaseUrl()).toBe("https://base.example.test");

    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
    expect(appBaseUrl()).toBe("http://localhost:3000");
  });
});
