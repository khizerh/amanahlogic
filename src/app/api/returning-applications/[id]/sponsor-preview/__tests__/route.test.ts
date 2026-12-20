/**
 * GET /api/returning-applications/[id]/sponsor-preview
 *
 * The review sheet asks "what would approving do?" for values the admin is still typing.
 * Pinned here: the query string is turned into review values the right way round
 * ("absent" = use what is saved, "present but empty" = never paid), only the three
 * known fee statuses get through, and errors keep their own status.
 *
 * Mocked: auth and previewSponsoredApproval (tested on its own). Real: the route.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  getOrganizationId: vi.fn(),
  previewSponsoredApproval: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status || 200 }),
  },
}));
vi.mock("@/lib/auth/get-organization-id", () => ({ getOrganizationId: h.getOrganizationId }));
vi.mock("@/lib/sponsorship/approve-request", () => ({
  previewSponsoredApproval: h.previewSponsoredApproval,
  SponsoredApprovalError: class SponsoredApprovalError extends Error {
    constructor(message: string, public status: number) {
      super(message);
    }
  },
}));

import { GET } from "../route";
import { SponsoredApprovalError } from "@/lib/sponsorship/approve-request";

const ORG = "org_1";

function get(query = "") {
  return GET({ url: `https://app.example.test/api/returning-applications/app_1/sponsor-preview${query}` } as unknown as Request, {
    params: Promise.resolve({ id: "app_1" }),
  }) as unknown as Promise<{ status: number; body: Record<string, unknown> }>;
}

const valuesPassed = () => h.previewSponsoredApproval.mock.calls[0][0].values;

beforeEach(() => {
  vi.resetAllMocks();
  h.getOrganizationId.mockResolvedValue(ORG);
  h.previewSponsoredApproval.mockResolvedValue({ plan: { ok: true } });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET sponsor-preview", () => {
  it("asks for the preview in the admin's organization for this application", async () => {
    const res = await get();

    expect(h.previewSponsoredApproval).toHaveBeenCalledTimes(1);
    expect(h.previewSponsoredApproval.mock.calls[0][0]).toMatchObject({ organizationId: ORG, applicationId: "app_1" });
    expect(res).toEqual({ status: 200, body: { success: true, preview: { plan: { ok: true } } } });
  });

  it("401 when not logged in, and does nothing", async () => {
    h.getOrganizationId.mockRejectedValue(new Error("User not authenticated"));

    const res = await get();

    expect(res.status).toBe(401);
    expect(h.previewSponsoredApproval).not.toHaveBeenCalled();
  });

  describe("paidThrough", () => {
    it("is left out when the query string has none, so the saved date is used", async () => {
      await get();

      expect("paidThrough" in valuesPassed()).toBe(false);
    });

    it("is passed on as a date when given", async () => {
      await get("?paidThrough=2026-12-31");

      expect(valuesPassed().paidThrough).toBe("2026-12-31");
    });

    it("is passed on as an empty string when present but empty, meaning never paid", async () => {
      await get("?paidThrough=");

      expect("paidThrough" in valuesPassed()).toBe(true);
      expect(valuesPassed().paidThrough).toBe("");
    });

    it("is not validated here: a bad date goes to the planner, which reports it", async () => {
      await get("?paidThrough=garbage");

      expect(valuesPassed().paidThrough).toBe("garbage");
    });
  });

  describe("enrollmentFeeStatus", () => {
    it.each(["unpaid", "paid", "waived"])("passes %s on", async (status) => {
      await get(`?enrollmentFeeStatus=${status}`);

      expect(valuesPassed().enrollmentFeeStatus).toBe(status);
    });

    it.each([["bogus"], ["Waived"], [""], ["unpaid%20"]])("drops %j, so the saved status is used", async (status) => {
      await get(`?enrollmentFeeStatus=${status}`);

      expect("enrollmentFeeStatus" in valuesPassed()).toBe(false);
    });

    it("is left out when absent", async () => {
      await get();

      expect("enrollmentFeeStatus" in valuesPassed()).toBe(false);
    });
  });

  it("passes both values together", async () => {
    await get("?paidThrough=2026-12-31&enrollmentFeeStatus=waived");

    expect(valuesPassed()).toEqual({ paidThrough: "2026-12-31", enrollmentFeeStatus: "waived" });
  });

  it("ignores other query parameters, so nothing else can be injected into the values", async () => {
    await get("?paidThrough=2026-12-31&organizationId=org_other&reviewedBy=someone&status=approved");

    expect(valuesPassed()).toEqual({ paidThrough: "2026-12-31" });
    expect(h.previewSponsoredApproval.mock.calls[0][0].organizationId).toBe(ORG);
  });

  it("passes a SponsoredApprovalError through with its status and message", async () => {
    h.previewSponsoredApproval.mockRejectedValue(new SponsoredApprovalError("Application not found", 404));

    const res = await get();

    expect(res).toEqual({ status: 404, body: { error: "Application not found" } });
  });

  it("hides any other failure behind a generic 500", async () => {
    h.previewSponsoredApproval.mockRejectedValue(new Error('relation "secret" does not exist'));

    const res = await get();

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/secret/);
  });
});
