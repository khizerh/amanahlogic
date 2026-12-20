import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  class RefundError extends Error {
    constructor(message: string, public status: number) {
      super(message);
      this.name = "RefundError";
    }
  }
  return {
    RefundError,
    getOrganizationId: vi.fn(),
    getUser: vi.fn(),
    refundPayment: vi.fn(),
  };
});

vi.mock("@/lib/auth/get-organization-id", () => ({ getOrganizationId: h.getOrganizationId }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: h.getUser } })),
}));
vi.mock("@/lib/billing/refund-payment", () => ({ refundPayment: h.refundPayment, RefundError: h.RefundError }));

import { POST } from "../route";

const params = (id = "pay_1") => ({ params: Promise.resolve({ id }) });
const req = (body?: unknown, raw?: string) =>
  new Request("http://localhost/api/payments/pay_1/refund", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.getOrganizationId.mockResolvedValue("org_1");
  h.getUser.mockResolvedValue({ data: { user: { id: "u1", email: "admin@example.com" } } });
  h.refundPayment.mockResolvedValue({ paymentId: "pay_1", refundedCents: 100 });
});

describe("auth", () => {
  it("no organization → 401, refundPayment not called", async () => {
    h.getOrganizationId.mockRejectedValue(new Error("no org"));
    const res = await POST(req({}), params());
    expect(res.status).toBe(401);
    expect(h.refundPayment).not.toHaveBeenCalled();
  });
  it("no signed-in user → 401, refundPayment not called", async () => {
    h.getUser.mockResolvedValue({ data: { user: null } });
    const res = await POST(req({}), params());
    expect(res.status).toBe(401);
    expect(h.refundPayment).not.toHaveBeenCalled();
  });
});

describe("body validation", () => {
  it.each([
    [{ amount: "10" }],
    [{ amount: true }],
    [{ amount: {} }],
    [{ takeBackMonths: "2" }],
    [{ takeBackMonths: [1] }],
  ])("%j → 400, refundPayment not called", async (body) => {
    const res = await POST(req(body), params());
    expect(res.status).toBe(400);
    expect(h.refundPayment).not.toHaveBeenCalled();
  });
  it("numbers pass through to refundPayment with org, id, email", async () => {
    await POST(req({ amount: 12.5, takeBackMonths: 2, reason: "dupe" }), params("pay_9"));
    expect(h.refundPayment).toHaveBeenCalledWith({
      organizationId: "org_1",
      paymentId: "pay_9",
      amount: 12.5,
      takeBackMonths: 2,
      reason: "dupe",
      refundedBy: "admin@example.com",
    });
  });
  it("non-string reason is dropped", async () => {
    await POST(req({ reason: 5 }), params());
    expect(h.refundPayment.mock.calls[0][0].reason).toBeNull();
  });
  it("null amount / months mean 'default'", async () => {
    await POST(req({ amount: null, takeBackMonths: null }), params());
    expect(h.refundPayment.mock.calls[0][0]).toMatchObject({ amount: null, takeBackMonths: null });
  });
  it.each([[undefined, ""], [undefined, "not json{"]])(
    "empty / invalid body is 'refund everything left' (%#)",
    async (_b, raw) => {
      const res = await POST(req(undefined, raw), params());
      expect(res.status).toBe(200);
      expect(h.refundPayment.mock.calls[0][0]).toMatchObject({ amount: null, takeBackMonths: null, reason: null });
    }
  );
  // SOURCE BUG (route.ts:36-42): a body of literal `null` parses fine, then `body.amount` throws a
  // TypeError and the caller gets a 500. Intended: treated like an empty body ("refund everything left").
  it("a literal JSON null body is treated as 'refund everything left'", async () => {
    const res = await POST(req(undefined, "null"), params());
    expect(res.status).toBe(200);
    expect(h.refundPayment.mock.calls[0][0]).toMatchObject({ amount: null, takeBackMonths: null });
  });
  it("a JSON array / string body does not crash into a 500", async () => {
    const res = await POST(req(undefined, '"hello"'), params());
    expect(res.status).toBe(200);
    expect(h.refundPayment.mock.calls[0][0].amount).toBeNull();
  });
  it("refundedBy is null when the user has no email", async () => {
    h.getUser.mockResolvedValue({ data: { user: { id: "u1", email: null } } });
    await POST(req({}), params());
    expect(h.refundPayment.mock.calls[0][0].refundedBy).toBeNull();
  });
});

describe("responses", () => {
  it("success wraps the result", async () => {
    const res = await POST(req({}), params());
    expect(await res.json()).toEqual({ success: true, refund: { paymentId: "pay_1", refundedCents: 100 } });
  });
  it("RefundError status and message pass through", async () => {
    h.refundPayment.mockRejectedValue(new h.RefundError("Payment not found", 404));
    const res = await POST(req({}), params());
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("Payment not found");
  });
  it("unknown errors → 500 with a generic message, no internal detail", async () => {
    h.refundPayment.mockRejectedValue(new Error("connection to db-prod-7 at 10.0.0.5 refused"));
    const res = await POST(req({}), params());
    expect(res.status).toBe(500);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("db-prod-7");
    expect(text).not.toContain("10.0.0.5");
  });
  it("a non-Error thrown (e.g. supabase error object) → 500 generic", async () => {
    h.refundPayment.mockRejectedValue({ message: "secret column x", code: "42703" });
    const res = await POST(req({}), params());
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
  });
});
