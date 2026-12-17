import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockGetOrganizationId, mockGetById, mockUpdate, mockOrgGetById, mockSetChargeDate } = vi.hoisted(() => ({
  mockGetOrganizationId: vi.fn(),
  mockGetById: vi.fn(),
  mockUpdate: vi.fn(),
  mockOrgGetById: vi.fn(),
  mockSetChargeDate: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({
  NextResponse: {
    json: vi.fn((body: unknown, init?: { status?: number }) => ({ body, status: init?.status || 200 })),
  },
}));
vi.mock("@/lib/auth/get-organization-id", () => ({ getOrganizationId: mockGetOrganizationId }));
vi.mock("@/lib/database/memberships", () => ({
  MembershipsService: { getById: mockGetById, update: mockUpdate },
}));
vi.mock("@/lib/database/organizations", () => ({ OrganizationsService: { getById: mockOrgGetById } }));
vi.mock("@/lib/stripe", () => ({ setSubscriptionNextChargeDate: mockSetChargeDate }));
vi.mock("@/lib/billing/invoice-generator", () => ({ getTodayInOrgTimezone: () => "2026-12-16" }));

import { POST } from "../route";

const ORG = "org-1";
const call = (body: unknown) =>
  POST({ json: async () => body } as unknown as Request) as unknown as Promise<{
    body: Record<string, unknown>;
    status: number;
  }>;

const membership = (over: Record<string, unknown> = {}) => ({
  id: "ms-1",
  organizationId: ORG,
  status: "current",
  nextPaymentDue: "2027-04-17",
  stripeSubscriptionId: null,
  subscriptionStatus: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetOrganizationId.mockResolvedValue(ORG);
  mockOrgGetById.mockResolvedValue({ timezone: "America/Los_Angeles" });
  mockUpdate.mockResolvedValue({});
  mockSetChargeDate.mockResolvedValue(undefined);
});

describe("POST /api/memberships/paid-through", () => {
  it("manual member: moves the ledger only", async () => {
    mockGetById.mockResolvedValue(membership());
    const res = await call({ membershipId: "ms-1", paidThrough: "2026-12-31" });
    expect(res.status).toBe(200);
    expect(mockSetChargeDate).not.toHaveBeenCalled();
    expect(mockUpdate).toHaveBeenCalledWith({ id: "ms-1", nextPaymentDue: "2027-01-01", billingAnniversaryDay: 1 });
    expect(res.body.stripeUpdated).toBe(false);
  });

  it("auto-pay member: moves Stripe to the same day, then the ledger", async () => {
    mockGetById.mockResolvedValue(membership({ stripeSubscriptionId: "sub_1", subscriptionStatus: "trialing" }));
    const res = await call({ membershipId: "ms-1", paidThrough: "2026-12-31" });
    expect(res.status).toBe(200);
    expect(mockSetChargeDate).toHaveBeenCalledWith("sub_1", Date.UTC(2027, 0, 1) / 1000);
    expect(mockUpdate).toHaveBeenCalledWith({
      id: "ms-1",
      nextPaymentDue: "2027-01-01",
      billingAnniversaryDay: 1,
      subscriptionStatus: "trialing",
    });
    expect(mockSetChargeDate.mock.invocationCallOrder[0]).toBeLessThan(mockUpdate.mock.invocationCallOrder[0]);
  });

  it("saves nothing when Stripe refuses", async () => {
    mockGetById.mockResolvedValue(membership({ stripeSubscriptionId: "sub_1", subscriptionStatus: "active" }));
    mockSetChargeDate.mockRejectedValue(new Error("No such subscription"));
    const res = await call({ membershipId: "ms-1", paidThrough: "2026-12-31" });
    expect(res.status).toBe(502);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("refuses an auto-pay date that is too soon, without touching Stripe", async () => {
    mockGetById.mockResolvedValue(membership({ stripeSubscriptionId: "sub_1", subscriptionStatus: "active" }));
    const res = await call({ membershipId: "ms-1", paidThrough: "2026-12-16" });
    expect(res.status).toBe(400);
    expect(mockSetChargeDate).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("refuses while a failed charge is still retrying, and for another org's member", async () => {
    mockGetById.mockResolvedValue(membership({ stripeSubscriptionId: "sub_1", subscriptionStatus: "past_due" }));
    expect((await call({ membershipId: "ms-1", paidThrough: "2026-12-31" })).status).toBe(409);
    mockGetById.mockResolvedValue(membership({ organizationId: "other" }));
    expect((await call({ membershipId: "ms-1", paidThrough: "2026-12-31" })).status).toBe(404);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
