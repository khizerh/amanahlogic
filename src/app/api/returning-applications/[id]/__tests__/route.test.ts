/**
 * PUT /api/returning-applications/[id]: the admin edits a pending application before approving it.
 *
 * New here: `paidThrough`, for sponsor requests only. The rule is the same one the member
 * page's "Set Paid Through" uses (planPaidThrough, real here), so a date this route saves
 * is one approval can use: the next day must be the 1st-28th and within three years of
 * today in the organization's timezone.
 *
 * Also pinned, because the same handler carries them: paidMonths, enrollmentFeeStatus and
 * adminNotes still validate and save exactly as before, and nothing is saved when any
 * field is bad (no half-applied edits).
 *
 * Mocked: auth, the DB services, "today". Real: the route and planPaidThrough.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  getOrganizationId: vi.fn(),
  appsGetById: vi.fn(),
  appsUpdate: vi.fn(),
  orgsGetById: vi.fn(),
  getToday: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status || 200 }),
  },
}));
vi.mock("@/lib/auth/get-organization-id", () => ({ getOrganizationId: h.getOrganizationId }));
vi.mock("@/lib/database/returning-applications", () => ({
  ReturningApplicationsService: { getById: h.appsGetById, update: h.appsUpdate },
}));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: { getById: h.orgsGetById } }));
vi.mock("@/lib/billing/invoice-generator", () => ({ getTodayInOrgTimezone: h.getToday }));

import { PUT } from "../route";

const ORG = "org_1";
const APP_ID = "app_1";
const TODAY = "2026-12-20";

function app(o: Record<string, unknown> = {}) {
  return { id: APP_ID, organizationId: ORG, status: "pending", kind: "sponsored", ...o };
}

function put(body: Record<string, unknown>) {
  return PUT({ json: async () => body } as unknown as Request, { params: Promise.resolve({ id: APP_ID }) }) as unknown as Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
}

beforeEach(() => {
  vi.resetAllMocks();
  h.getOrganizationId.mockResolvedValue(ORG);
  h.appsGetById.mockResolvedValue(app());
  h.appsUpdate.mockImplementation(async (input: Record<string, unknown>) => ({ ...app(), ...input }));
  h.orgsGetById.mockResolvedValue({ id: ORG, timezone: "America/Los_Angeles" });
  h.getToday.mockReturnValue(TODAY);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ===========================================================================
// The gate in front of every edit
// ===========================================================================
describe("PUT: auth and the application", () => {
  it.each([
    ["User not authenticated", 401],
    ["Authentication error: bad jwt", 401],
    ["User not linked to an organization", 403],
    ["something else broke", 401],
  ])("maps the auth failure '%s' to %i and touches nothing", async (message, status) => {
    h.getOrganizationId.mockRejectedValue(new Error(message));

    const res = await put({ paidMonths: 3 });

    expect(res.status).toBe(status);
    expect(h.appsGetById).not.toHaveBeenCalled();
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("404 when the application does not exist", async () => {
    h.appsGetById.mockResolvedValue(null);

    expect((await put({ paidMonths: 3 })).status).toBe(404);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("403 when it belongs to another organization", async () => {
    h.appsGetById.mockResolvedValue(app({ organizationId: "org_other" }));

    expect((await put({ paidMonths: 3 })).status).toBe(403);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it.each(["approved", "rejected"])("409 when it is already %s", async (status) => {
    h.appsGetById.mockResolvedValue(app({ status }));

    expect((await put({ paidThrough: "2026-12-31" })).status).toBe(409);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("400 when there is nothing to change", async () => {
    const res = await put({});

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/paidThrough/);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("400 when only unknown fields are sent", async () => {
    expect((await put({ status: "approved", kind: "sponsored" })).status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// paidThrough
// ===========================================================================
describe("PUT: paidThrough on a sponsor request", () => {
  it("saves a valid date", async () => {
    const res = await put({ paidThrough: "2026-12-31" });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    expect(h.appsUpdate).toHaveBeenCalledTimes(1);
    expect(h.appsUpdate).toHaveBeenCalledWith({ id: APP_ID, paidThrough: "2026-12-31" });
  });

  it("returns the saved application", async () => {
    const res = await put({ paidThrough: "2026-12-31" });

    expect(res.body.application).toMatchObject({ id: APP_ID, paidThrough: "2026-12-31" });
  });

  it.each([
    ["null", null],
    ["an empty string", ""],
  ])("clears the date when sent %s", async (_label, value) => {
    const res = await put({ paidThrough: value });

    expect(res.status).toBe(200);
    expect(h.appsUpdate).toHaveBeenCalledWith({ id: APP_ID, paidThrough: null });
  });

  it("clearing needs no date lookup", async () => {
    await put({ paidThrough: null });

    expect(h.orgsGetById).not.toHaveBeenCalled();
    expect(h.getToday).not.toHaveBeenCalled();
  });

  it("judges the date against today in the organization's own timezone", async () => {
    h.orgsGetById.mockResolvedValue({ id: ORG, timezone: "America/New_York" });

    await put({ paidThrough: "2026-12-31" });

    expect(h.getToday).toHaveBeenCalledWith("America/New_York");
  });

  it("falls back to Los Angeles time when the organization has none, or cannot be found", async () => {
    h.orgsGetById.mockResolvedValue({ id: ORG, timezone: null });
    await put({ paidThrough: "2026-12-31" });
    expect(h.getToday).toHaveBeenLastCalledWith("America/Los_Angeles");

    h.orgsGetById.mockResolvedValue(null);
    await put({ paidThrough: "2026-12-31" });
    expect(h.getToday).toHaveBeenLastCalledWith("America/Los_Angeles");
  });

  it("accepts a past date, since a member can owe past dues, and a future one", async () => {
    expect((await put({ paidThrough: "2025-12-31" })).status).toBe(200);
    expect((await put({ paidThrough: "2027-12-31" })).status).toBe(200);
  });

  it("accepts a date whose next day is the 28th, the last allowed", async () => {
    expect((await put({ paidThrough: "2027-01-27" })).status).toBe(200);
  });

  it.each([
    ["the 29th", "2026-12-28"],
    ["the 30th", "2027-04-29"],
    ["the 31st", "2027-01-30"],
  ])("rejects a date whose next day is %s, and saves nothing", async (_label, paidThrough) => {
    const res = await put({ paidThrough });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/1st to the 28th/);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["words", "next friday"],
    ["a date that does not exist", "2027-02-30"],
    ["a month that does not exist", "2027-13-01"],
    ["a timestamp", "2027-01-31T00:00:00Z"],
    ["unpadded numbers", "2027-1-31"],
  ])("rejects %s, and saves nothing", async (_label, paidThrough) => {
    const res = await put({ paidThrough });

    expect(res.status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ["a number", 20261231],
    ["a boolean", true],
    ["an object", { date: "2026-12-31" }],
    ["an array", ["2026-12-31"]],
  ])("rejects %s as the date, and saves nothing", async (_label, paidThrough) => {
    const res = await put({ paidThrough });

    expect(res.status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("rejects a date more than three years away either way", async () => {
    expect((await put({ paidThrough: "2030-12-31" })).status).toBe(400);
    expect((await put({ paidThrough: "2022-12-31" })).status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("never lets a request that is not a sponsor request carry a paid-through date", async () => {
    for (const kind of ["new", "returning"]) {
      h.appsGetById.mockResolvedValue(app({ kind }));

      const res = await put({ paidThrough: "2026-12-31" });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/sponsor request/);
    }
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("rejects it on a non-sponsored application even when it is null or empty", async () => {
    h.appsGetById.mockResolvedValue(app({ kind: "returning" }));

    expect((await put({ paidThrough: null })).status).toBe(400);
    expect((await put({ paidThrough: "" })).status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("rejects it on a non-sponsored application even when other valid fields come with it, saving none of them", async () => {
    h.appsGetById.mockResolvedValue(app({ kind: "returning" }));

    const res = await put({ paidThrough: "2026-12-31", paidMonths: 12, adminNotes: "hello" });

    expect(res.status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("still lets a non-sponsored application edit its other fields", async () => {
    h.appsGetById.mockResolvedValue(app({ kind: "returning" }));

    const res = await put({ paidMonths: 12 });

    expect(res.status).toBe(200);
    expect(h.appsUpdate).toHaveBeenCalledWith({ id: APP_ID, paidMonths: 12 });
  });
});

// ===========================================================================
// The fields that were here before
// ===========================================================================
describe("PUT: paidMonths, enrollmentFeeStatus and adminNotes", () => {
  it("saves them all together with a paid-through date", async () => {
    const res = await put({ paidMonths: 24, enrollmentFeeStatus: "waived", adminNotes: "Verified with the ledger", paidThrough: "2026-12-31" });

    expect(res.status).toBe(200);
    expect(h.appsUpdate).toHaveBeenCalledWith({
      id: APP_ID,
      paidMonths: 24,
      enrollmentFeeStatus: "waived",
      adminNotes: "Verified with the ledger",
      paidThrough: "2026-12-31",
    });
  });

  it("saves each one alone, and sends only what was asked for", async () => {
    await put({ paidMonths: 5 });
    expect(h.appsUpdate).toHaveBeenLastCalledWith({ id: APP_ID, paidMonths: 5 });

    await put({ enrollmentFeeStatus: "paid" });
    expect(h.appsUpdate).toHaveBeenLastCalledWith({ id: APP_ID, enrollmentFeeStatus: "paid" });

    await put({ adminNotes: "note" });
    expect(h.appsUpdate).toHaveBeenLastCalledWith({ id: APP_ID, adminNotes: "note" });
  });

  it("lets adminNotes be an empty string", async () => {
    await put({ adminNotes: "" });

    expect(h.appsUpdate).toHaveBeenCalledWith({ id: APP_ID, adminNotes: "" });
  });

  it.each(["unpaid", "paid", "waived"])("accepts the fee status %s", async (enrollmentFeeStatus) => {
    expect((await put({ enrollmentFeeStatus })).status).toBe(200);
  });

  it.each(["free", "", "Waived", null, 1])("rejects the fee status %j and saves nothing", async (enrollmentFeeStatus) => {
    const res = await put({ enrollmentFeeStatus });

    expect(res.status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it.each([0, 1, 60, 720])("accepts paidMonths %i", async (paidMonths) => {
    expect((await put({ paidMonths })).status).toBe(200);
  });

  it.each([-1, 721, 1.5, NaN, "12", null, 1e9])("rejects paidMonths %j and saves nothing", async (paidMonths) => {
    const res = await put({ paidMonths });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/paidMonths/);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("saves nothing when one field is good and another is bad", async () => {
    expect((await put({ paidMonths: 12, enrollmentFeeStatus: "bogus" })).status).toBe(400);
    expect((await put({ paidMonths: -4, paidThrough: "2026-12-31" })).status).toBe(400);
    expect((await put({ adminNotes: "ok", paidThrough: "2026-12-28" })).status).toBe(400);
    expect(h.appsUpdate).not.toHaveBeenCalled();
  });

  it("returns 500 with the message when saving fails", async () => {
    h.appsUpdate.mockRejectedValue(new Error("update failed"));

    const res = await put({ paidMonths: 3 });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("update failed");
  });
});
