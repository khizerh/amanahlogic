/**
 * refundPayment: moves real money. Mocked: Stripe, the server client factory.
 * Real: refund-plan and an in-memory database that applies filters.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeDb, type Row } from "./refund-fake-supabase";

const h = vi.hoisted(() => ({
  stripe: {
    charges: { retrieve: vi.fn() },
    paymentIntents: { retrieve: vi.fn() },
    refunds: { create: vi.fn(), list: vi.fn() },
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/stripe", () => ({ stripe: h.stripe }));
vi.mock("@/lib/supabase/server", () => ({ createClientForContext: vi.fn() }));

import { refundPayment, RefundError } from "../refund-payment";

const ORG = "org_1";

function payment(o: Row = {}): Row {
  return {
    id: "pay_1",
    organization_id: ORG,
    membership_id: "mem_1",
    type: "dues",
    method: "stripe",
    status: "completed",
    total_charged: 100,
    months_credited: 3,
    refunded_amount: 0,
    stripe_payment_intent_id: "pi_1",
    stripe_charge_id: "ch_1",
    stripe_refund_ids: [],
    notes: null,
    ...o,
  };
}
function membership(o: Row = {}): Row {
  return {
    id: "mem_1",
    organization_id: ORG,
    paid_months: 10,
    next_payment_due: "2027-06-15",
    enrollment_fee_status: "paid",
    ...o,
  };
}
function charge(o: Record<string, unknown> = {}) {
  return {
    id: "ch_1",
    status: "succeeded",
    amount: 10000,
    amount_refunded: 0,
    transfer: "tr_1",
    application_fee: "fee_1",
    ...o,
  };
}
function setup(p: Row = payment(), m: Row = membership(), opts = {}) {
  return fakeDb({ payments: [p], memberships: [m] }, opts);
}
const run = (db: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) =>
  refundPayment({ organizationId: ORG, paymentId: "pay_1", client: db.client, ...extra });
const pay = (db: ReturnType<typeof setup>) => db.tables.payments[0];
const mem = (db: ReturnType<typeof setup>) => db.tables.memberships[0];
const updates = (db: ReturnType<typeof setup>) => db.ops.filter((o) => o.kind === "update");

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  h.stripe.charges.retrieve.mockResolvedValue(charge());
  h.stripe.refunds.create.mockImplementation(async (p: { amount: number }) => ({
    id: "re_1",
    status: "succeeded",
    amount: p.amount,
  }));
  h.stripe.refunds.list.mockResolvedValue({ data: [] });
});

async function expectError(promise: Promise<unknown>, status: number) {
  const err = await promise.then(
    () => null,
    (e) => e
  );
  expect(err).toBeInstanceOf(RefundError);
  expect((err as RefundError).status).toBe(status);
  return err as RefundError;
}

describe("guards", () => {
  it("missing payment → 404, Stripe untouched", async () => {
    const db = setup();
    await expectError(refundPayment({ organizationId: ORG, paymentId: "nope", client: db.client }), 404);
    expect(h.stripe.charges.retrieve).not.toHaveBeenCalled();
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
  it("payment from another organization → 404, Stripe untouched, nothing written", async () => {
    const db = setup(payment({ organization_id: "org_other" }));
    await expectError(run(db), 404);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(h.stripe.charges.retrieve).not.toHaveBeenCalled();
    expect(updates(db)).toHaveLength(0);
  });
  it("membership from another organization → 404, no Stripe refund", async () => {
    const db = setup(payment(), membership({ organization_id: "org_other" }));
    await expectError(run(db), 404);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
  it("refunded → 409", async () => {
    await expectError(run(setup(payment({ status: "refunded" }))), 409);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
  it.each(["pending", "failed", "processing"])("%s → 400", async (status) => {
    await expectError(run(setup(payment({ status }))), 400);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
  it("stripe payment without any Stripe id → 400, no refund", async () => {
    const db = setup(payment({ stripe_charge_id: null, stripe_payment_intent_id: null }));
    await expectError(run(db), 400);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(updates(db)).toHaveLength(0);
  });
  it("finds the charge through the intent's latest_charge", async () => {
    h.stripe.paymentIntents.retrieve.mockResolvedValue({ latest_charge: charge({ id: "ch_via_pi" }) });
    const db = setup(payment({ stripe_charge_id: null }));
    await run(db);
    expect(h.stripe.charges.retrieve).not.toHaveBeenCalled();
    expect(h.stripe.refunds.create.mock.calls[0][0].charge).toBe("ch_via_pi");
  });
  it("intent whose latest_charge is only an id string → 400", async () => {
    h.stripe.paymentIntents.retrieve.mockResolvedValue({ latest_charge: "ch_x" });
    await expectError(run(setup(payment({ stripe_charge_id: null }))), 400);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
  it.each(["pending", "failed"])("charge status %s → 400", async (status) => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ status }));
    const db = setup();
    await expectError(run(db), 400);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(updates(db)).toHaveLength(0);
  });
});

describe("the core rule: what is sent to Stripe", () => {
  it("transfer + application fee → reverse_transfer and refund_application_fee, cents, idempotency key", async () => {
    await run(setup(), { amount: 40.5 });
    const [params, opts] = h.stripe.refunds.create.mock.calls[0];
    expect(params.charge).toBe("ch_1");
    expect(params.amount).toBe(4050);
    expect(params.reverse_transfer).toBe(true);
    expect(params.refund_application_fee).toBe(true);
    expect(typeof opts.idempotencyKey).toBe("string");
    expect(opts.idempotencyKey.length).toBeGreaterThan(0);
  });
  it("no transfer, no fee → keys are absent (not false/undefined-valued)", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ transfer: null, application_fee: null }));
    const res = await run(setup());
    const params = h.stripe.refunds.create.mock.calls[0][0];
    expect("reverse_transfer" in params).toBe(false);
    expect("refund_application_fee" in params).toBe(false);
    expect(res.transferReversed).toBe(false);
  });
  it("transfer but no application fee → only reverse_transfer", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ application_fee: null }));
    await run(setup());
    const params = h.stripe.refunds.create.mock.calls[0][0];
    expect(params.reverse_transfer).toBe(true);
    expect("refund_application_fee" in params).toBe(false);
  });
  it("application fee but no transfer → only refund_application_fee", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ transfer: null }));
    await run(setup());
    const params = h.stripe.refunds.create.mock.calls[0][0];
    expect("reverse_transfer" in params).toBe(false);
    expect(params.refund_application_fee).toBe(true);
  });
  it("same payment, amount and ledger state → same idempotency key; different amount → different", async () => {
    await run(setup(), { amount: 30 });
    await run(setup(), { amount: 30 });
    await run(setup(), { amount: 31 });
    const keys = h.stripe.refunds.create.mock.calls.map((c) => c[1].idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });
  it("different ledger state → different key (a later refund of the same size is a new refund)", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 3000 }));
    await run(setup(payment({ refunded_amount: 30 })), { amount: 30 });
    await run(setup(), { amount: 30 });
    const keys = h.stripe.refunds.create.mock.calls.map((c) => c[1].idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });
  it("different payment ids → different keys", async () => {
    await run(setup(), { amount: 30 });
    const db2 = setup(payment({ id: "pay_2" }));
    await refundPayment({ organizationId: ORG, paymentId: "pay_2", client: db2.client, amount: 30 });
    const keys = h.stripe.refunds.create.mock.calls.map((c) => c[1].idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });
  it("uses the charge's amount, not the ledger's, for the total", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount: 12000 }));
    await run(setup(payment({ total_charged: 100 })));
    expect(h.stripe.refunds.create.mock.calls[0][0].amount).toBe(12000);
  });
});

describe("amount validation happens before Stripe", () => {
  it.each([100.01, 0, -1, NaN])("amount %s never reaches refunds.create", async (amount) => {
    const db = setup();
    await expectError(run(db, { amount }), 400);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(updates(db)).toHaveLength(0);
  });
  it("more than is left after a prior partial refund", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 6000 }));
    const db = setup(payment({ refunded_amount: 60 }));
    await expectError(run(db, { amount: 40.01 }), 400);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
  it("bad takeBackMonths is rejected before Stripe", async () => {
    await expectError(run(setup(), { takeBackMonths: 4 }), 400);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
});

describe("order: Stripe first, ledger second", () => {
  it("refunds.create throws → RefundError 400, database unchanged", async () => {
    h.stripe.refunds.create.mockRejectedValue(new Error("card_declined"));
    const db = setup();
    const err = await expectError(run(db), 400);
    expect(err.message).toContain("card_declined");
    expect(updates(db)).toHaveLength(0);
    expect(pay(db).status).toBe("completed");
    expect(mem(db).paid_months).toBe(10);
  });
  it.each(["failed", "canceled"])("refund comes back %s → nothing changes", async (status) => {
    h.stripe.refunds.create.mockResolvedValue({ id: "re_x", status });
    const db = setup();
    await expectError(run(db), 400);
    expect(updates(db)).toHaveLength(0);
  });
  it("pending refund status is accepted and recorded", async () => {
    h.stripe.refunds.create.mockResolvedValue({ id: "re_p", status: "pending" });
    const db = setup();
    await run(db);
    expect(pay(db).status).toBe("refunded");
  });
  it("ledger is written only after refunds.create resolved", async () => {
    const order: string[] = [];
    h.stripe.refunds.create.mockImplementation(async () => {
      order.push("stripe");
      return { id: "re_1", status: "succeeded" };
    });
    const db = setup();
    const origFrom = (db.client as unknown as { from: (t: string) => unknown }).from;
    (db.client as unknown as { from: (t: string) => unknown }).from = (t: string) => {
      const b = origFrom(t) as { update: (v: Row) => unknown };
      const u = b.update;
      b.update = (v: Row) => {
        order.push(`update:${t}`);
        return u(v);
      };
      return b;
    };
    await run(db);
    expect(order[0]).toBe("stripe");
    expect(order).toContain("update:payments");
  });
});

describe("ledger after a Stripe refund", () => {
  it("full refund: refunded, amount, refunded_at, ids appended, notes appended", async () => {
    const db = setup(payment({ notes: "Paid at the front desk", stripe_refund_ids: ["re_old"] }));
    const res = await run(db, { refundedBy: "admin@example.com", reason: "charged twice" });
    const p = pay(db);
    expect(p.status).toBe("refunded");
    expect(p.refunded_amount).toBe(100);
    expect(typeof p.refunded_at).toBe("string");
    expect(p.stripe_refund_ids).toEqual(["re_old", "re_1"]);
    expect(String(p.notes).startsWith("Paid at the front desk\n")).toBe(true);
    expect(p.notes).toContain("$100.00");
    expect(p.notes).toContain("admin@example.com");
    expect(p.notes).toContain("charged twice");
    expect(p.notes).toContain("re_1");
    expect(res).toMatchObject({ refundedCents: 10000, totalRefundedCents: 10000, isFull: true, stripeRefundId: "re_1", transferReversed: true });
    expect(res.warning).toBeUndefined();
  });
  it("partial refund stays completed with the partial amount", async () => {
    const db = setup();
    const res = await run(db, { amount: 25.25 });
    expect(pay(db).status).toBe("completed");
    expect(pay(db).refunded_amount).toBe(25.25);
    expect(res.isFull).toBe(false);
    expect(res.takeBackMonths).toBe(0);
  });
  it("second partial that completes the total → refunded", async () => {
    const db = setup();
    await run(db, { amount: 60 });
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 6000 }));
    h.stripe.refunds.create.mockResolvedValue({ id: "re_2", status: "succeeded" });
    const res = await run(db, { amount: 40 });
    expect(pay(db).status).toBe("refunded");
    expect(pay(db).refunded_amount).toBe(100);
    expect(pay(db).stripe_refund_ids).toEqual(["re_1", "re_2"]);
    expect(res.isFull).toBe(true);
  });
  it("507.01 refunded 463.44 then 43.57 ends refunded, ledger exactly 507.01", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount: 50701 }));
    const db = setup(payment({ total_charged: 507.01 }));
    await run(db, { amount: 463.44 });
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount: 50701, amount_refunded: 46344 }));
    h.stripe.refunds.create.mockResolvedValue({ id: "re_2", status: "succeeded" });
    await run(db, { amount: 43.57 });
    expect(pay(db).status).toBe("refunded");
    expect(pay(db).refunded_amount).toBe(507.01);
  });
  it("update is filtered by organization and the old refunded_amount", async () => {
    const db = setup();
    await run(db, { amount: 10 });
    const u = updates(db).find((o) => o.table === "payments")!;
    expect(u.filters).toContainEqual(["organization_id", ORG]);
    expect(u.filters).toContainEqual(["refunded_amount", 0]);
    expect(u.filters).toContainEqual(["id", "pay_1"]);
  });
});

describe("months", () => {
  it("full refund takes back all months and moves the due date", async () => {
    const db = setup();
    const res = await run(db);
    expect(mem(db).paid_months).toBe(7);
    expect(mem(db).next_payment_due).toBe("2027-03-15");
    expect(res.takeBackMonths).toBe(3);
  });
  it("explicit months on a partial refund", async () => {
    const db = setup();
    await run(db, { amount: 10, takeBackMonths: 2 });
    expect(mem(db).paid_months).toBe(8);
    expect(mem(db).next_payment_due).toBe("2027-04-15");
  });
  it("never below 0", async () => {
    const db = setup(payment(), membership({ paid_months: 1 }));
    await run(db);
    expect(mem(db).paid_months).toBe(0);
  });
  it("0 months leaves the membership row untouched (no update at all)", async () => {
    const db = setup();
    await run(db, { amount: 10 });
    expect(updates(db).filter((o) => o.table === "memberships")).toHaveLength(0);
    expect(mem(db).paid_months).toBe(10);
    expect(mem(db).next_payment_due).toBe("2027-06-15");
  });
  it("explicit takeBackMonths 0 on a full refund leaves membership alone", async () => {
    const db = setup();
    await run(db, { takeBackMonths: 0 });
    expect(mem(db).paid_months).toBe(10);
  });
  it("membership update is filtered by organization", async () => {
    const db = setup();
    await run(db);
    const u = updates(db).find((o) => o.table === "memberships")!;
    expect(u.filters).toContainEqual(["organization_id", ORG]);
    expect(u.filters).toContainEqual(["id", "mem_1"]);
  });
  it("no due date: paid months drop, due date not invented", async () => {
    const db = setup(payment(), membership({ next_payment_due: null }));
    await run(db);
    expect(mem(db).paid_months).toBe(7);
    expect(mem(db).next_payment_due).toBeNull();
  });
});

describe("enrollment fee", () => {
  const fee = (o: Row = {}) => payment({ type: "enrollment_fee", months_credited: 0, ...o });
  it("full refund: paid → unpaid", async () => {
    const db = setup(fee());
    await run(db);
    expect(mem(db).enrollment_fee_status).toBe("unpaid");
  });
  it("partial refund: unchanged", async () => {
    const db = setup(fee());
    await run(db, { amount: 10 });
    expect(mem(db).enrollment_fee_status).toBe("paid");
  });
  it("waived is never changed", async () => {
    const db = setup(fee(), membership({ enrollment_fee_status: "waived" }));
    await run(db);
    expect(mem(db).enrollment_fee_status).toBe("waived");
  });
  it("a dues payment's full refund never touches enrollment fee status", async () => {
    const db = setup();
    await run(db);
    expect(mem(db).enrollment_fee_status).toBe("paid");
  });
  it("partial then completing refund flips it", async () => {
    const db = setup(fee());
    await run(db, { amount: 10 });
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 1000 }));
    h.stripe.refunds.create.mockResolvedValue({ id: "re_2", status: "succeeded" });
    await run(db, { amount: 90 });
    expect(mem(db).enrollment_fee_status).toBe("unpaid");
  });
});

describe.each(["cash", "check", "zelle"])("%s payment", (method) => {
  const mk = () => setup(payment({ method, stripe_charge_id: null, stripe_payment_intent_id: null }));
  it("Stripe is never touched; ledger updated; stripeRefundId null", async () => {
    const db = mk();
    const res = await run(db);
    expect(h.stripe.charges.retrieve).not.toHaveBeenCalled();
    expect(h.stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(h.stripe.refunds.list).not.toHaveBeenCalled();
    expect(res.stripeRefundId).toBeNull();
    expect(res.transferReversed).toBe(false);
    expect(pay(db).status).toBe("refunded");
    expect(pay(db).refunded_amount).toBe(100);
    expect(pay(db).stripe_refund_ids).toEqual([]);
    expect(mem(db).paid_months).toBe(7);
  });
  it("even when stray Stripe ids exist on the row", async () => {
    const db = setup(payment({ method }));
    await run(db, { amount: 20 });
    expect(h.stripe.charges.retrieve).not.toHaveBeenCalled();
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(pay(db).refunded_amount).toBe(20);
  });
  it("partial then rest", async () => {
    const db = mk();
    await run(db, { amount: 30 });
    expect(pay(db).status).toBe("completed");
    await run(db, { amount: 70 });
    expect(pay(db).status).toBe("refunded");
  });
  it("over-refund is rejected", async () => {
    const db = mk();
    await expectError(run(db, { amount: 100.01 }), 400);
    expect(updates(db)).toHaveLength(0);
  });
  it("a failed ledger write is an error (nothing went out, so retry is safe)", async () => {
    const db = setup(payment({ method, stripe_charge_id: null }), membership(), { failUpdate: { payments: { message: "boom" } } });
    await expectError(run(db), 500);
  });
});

describe("Stripe already shows more than the ledger", () => {
  it("no new refund; ledger brought up; ids recorded; warning; months untouched", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 10000 }));
    h.stripe.refunds.list.mockResolvedValue({
      data: [
        { id: "re_known", status: "succeeded" },
        { id: "re_hand", status: "succeeded" },
        { id: "re_bad", status: "failed" },
      ],
    });
    const db = setup(payment({ stripe_refund_ids: ["re_known"] }));
    const res = await run(db);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(pay(db).status).toBe("refunded");
    expect(pay(db).refunded_amount).toBe(100);
    expect(pay(db).stripe_refund_ids).toEqual(["re_known", "re_hand"]);
    expect(res.refundedCents).toBe(0);
    expect(res.warning).toBeTruthy();
    expect(res.totalRefundedCents).toBe(10000);
    expect(res.isFull).toBe(true);
    expect(mem(db).paid_months).toBe(10);
    expect(mem(db).next_payment_due).toBe("2027-06-15");
    expect(updates(db).filter((o) => o.table === "memberships")).toHaveLength(0);
  });
  it("partial figure: stays completed", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 3000 }));
    h.stripe.refunds.list.mockResolvedValue({ data: [{ id: "re_hand", status: "succeeded" }] });
    const db = setup();
    const res = await run(db, { amount: 5 });
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
    expect(pay(db).status).toBe("completed");
    expect(pay(db).refunded_amount).toBe(30);
    expect(res.isFull).toBe(false);
    expect(res.refundedCents).toBe(0);
  });
  it("sync update is organization-filtered and conditional; if it matches 0 rows → 500, no refund", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 3000 }));
    const db = setup(payment(), membership(), { zeroRowUpdate: { payments: true } });
    await expectError(run(db), 500);
    const u = updates(db)[0];
    expect(u.filters).toContainEqual(["organization_id", ORG]);
    expect(u.filters).toContainEqual(["refunded_amount", 0]);
    expect(h.stripe.refunds.create).not.toHaveBeenCalled();
  });
  it("ledger higher than Stripe's figure does not take the sync path", async () => {
    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 2000 }));
    const db = setup(payment({ refunded_amount: 30 }));
    await run(db, { amount: 10 });
    expect(h.stripe.refunds.create).toHaveBeenCalledTimes(1);
  });
});

describe("ledger fails after a successful Stripe refund", () => {
  it("does not throw; carries the refund id and a warning", async () => {
    const db = setup(payment(), membership(), { failUpdate: { payments: { message: "db down" } } });
    const res = await run(db);
    expect(res.stripeRefundId).toBe("re_1");
    expect(res.warning).toBeTruthy();
    expect(pay(db).status).toBe("completed");
    expect(mem(db).paid_months).toBe(10);
  });
  it("two presses: refunds.create is called exactly once, second press syncs the ledger", async () => {
    const stripeState = { amount_refunded: 0 };
    h.stripe.charges.retrieve.mockImplementation(async () => charge({ amount_refunded: stripeState.amount_refunded }));
    h.stripe.refunds.create.mockImplementation(async (p: { amount: number }) => {
      stripeState.amount_refunded += p.amount;
      return { id: "re_1", status: "succeeded" };
    });
    h.stripe.refunds.list.mockImplementation(async () => ({ data: [{ id: "re_1", status: "succeeded" }] }));

    const db = setup(payment(), membership(), { failUpdate: { payments: { message: "db down" } } });
    const first = await run(db);
    expect(first.warning).toBeTruthy();
    expect(first.stripeRefundId).toBe("re_1");

    db.state.options = {}; // database is back
    const second = await run(db);

    expect(h.stripe.refunds.create).toHaveBeenCalledTimes(1);
    expect(second.refundedCents).toBe(0);
    expect(second.warning).toBeTruthy();
    expect(pay(db).status).toBe("refunded");
    expect(pay(db).refunded_amount).toBe(100);
    expect(pay(db).stripe_refund_ids).toEqual(["re_1"]);
    // months are not taken back by the sync path: documented in the warning
    expect(mem(db).paid_months).toBe(10);
  });
  it("membership update failure after ledger success → warning, still no throw", async () => {
    const db = setup(payment(), membership(), { failUpdate: { memberships: { message: "nope" } } });
    const res = await run(db);
    expect(pay(db).status).toBe("refunded");
    expect(res.warning).toBeTruthy();
  });
});

describe("concurrency", () => {
  it("conditional update matches 0 rows → second request does not add its amount again", async () => {
    const db = setup(payment(), membership(), { zeroRowUpdate: { payments: true } });
    const res = await run(db, { amount: 10 });
    expect(pay(db).refunded_amount).toBe(0);
    expect(res.warning).toBeTruthy();
    expect(updates(db).filter((o) => o.table === "memberships")).toHaveLength(0);
  });
  it("real race: the row changes between read and write", async () => {
    // Request B finishes its ledger write while A's Stripe call is in flight.
    const db = setup();
    h.stripe.refunds.create.mockImplementation(async () => {
      pay(db).refunded_amount = 40;
      return { id: "re_A", status: "succeeded" };
    });
    const res = await run(db, { amount: 10 });
    expect(pay(db).refunded_amount).toBe(40); // A did not overwrite B's figure
    expect(res.warning).toBeTruthy();
  });
});

describe("organization filter", () => {
  it("every read and write carries organization_id", async () => {
    const db = setup();
    await run(db);
    expect(db.ops.length).toBeGreaterThanOrEqual(4);
    for (const op of db.ops) {
      expect(op.filters, `${op.kind} on ${op.table}`).toContainEqual(["organization_id", ORG]);
    }
  });
  it("same filters on the cash path and the sync path", async () => {
    const cash = setup(payment({ method: "cash" }));
    await run(cash);
    for (const op of cash.ops) expect(op.filters).toContainEqual(["organization_id", ORG]);

    h.stripe.charges.retrieve.mockResolvedValue(charge({ amount_refunded: 500 }));
    const sync = setup();
    await run(sync);
    for (const op of sync.ops) expect(op.filters).toContainEqual(["organization_id", ORG]);
  });
});
