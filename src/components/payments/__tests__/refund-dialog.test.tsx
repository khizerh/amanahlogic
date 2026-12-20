import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: h.success, warning: h.warning, error: h.error } }));

import { RefundDialog, type RefundablePayment } from "../refund-dialog";

const WAIT = { timeout: 4000 };
const pay = (o: Partial<RefundablePayment> = {}): RefundablePayment => ({
  id: "pay_42",
  method: "stripe",
  type: "dues",
  totalCharged: 100,
  amount: 95,
  monthsCredited: 3,
  refundedAmount: 0,
  ...o,
});

let fetchMock: ReturnType<typeof vi.fn>;
const okResponse = (refund: Record<string, unknown> = { refundedCents: 10000, stripeRefundId: "re_1" }) => ({
  ok: true,
  json: async () => ({ success: true, refund }),
});

function mount(p = pay(), onDone = vi.fn(), onOpenChange = vi.fn()) {
  render(<RefundDialog payment={p} memberName="Zaynab Quill" open onOpenChange={onOpenChange} onDone={onDone} />);
  return { onDone, onOpenChange };
}
const amountInput = () => screen.getByLabelText("Amount to refund") as HTMLInputElement;
const refundButton = () => screen.getByRole("button", { name: /^Refund( \$|$)/ });

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock = vi.fn().mockResolvedValue(okResponse());
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("RefundDialog", () => {
  it("prefills the full remaining amount and shows it on the button", () => {
    mount();
    expect(amountInput().value).toBe("100.00");
    expect(refundButton()).toHaveTextContent("Refund $100.00");
    expect(refundButton()).toBeEnabled();
  });
  it("prefills only what is left and shows what was already refunded", () => {
    mount(pay({ refundedAmount: 40 }));
    expect(amountInput().value).toBe("60.00");
    expect(screen.getByText(/\$40\.00 was already refunded/)).toBeInTheDocument();
    expect(refundButton()).toHaveTextContent("Refund $60.00");
  });
  it("typing more than is left shows the error and disables Refund", async () => {
    mount(pay({ refundedAmount: 40 }));
    await userEvent.clear(amountInput());
    await userEvent.type(amountInput(), "60.01");
    expect(screen.getByText(/most that can be refunded is \$60\.00/)).toBeInTheDocument();
    expect(refundButton()).toBeDisabled();
    await userEvent.click(refundButton());
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("empty and zero amounts disable the button", async () => {
    mount();
    await userEvent.clear(amountInput());
    expect(refundButton()).toBeDisabled();
    await userEvent.type(amountInput(), "0");
    expect(refundButton()).toBeDisabled();
  });
  it("partial amount updates the button label", async () => {
    mount();
    await userEvent.clear(amountInput());
    await userEvent.type(amountInput(), "25.5");
    expect(refundButton()).toHaveTextContent("Refund $25.50");
    expect(screen.getByText(/stays Completed/)).toBeInTheDocument();
  });
  it("stripe payment says it goes back to the card; non-Stripe says the admin hands it back", () => {
    const { unmount } = render(<RefundDialog payment={pay()} open onOpenChange={vi.fn()} onDone={vi.fn()} />);
    expect(screen.getByText(/goes back to the member's card or bank/)).toBeInTheDocument();
    unmount();
    mount(pay({ method: "cash" }));
    expect(screen.getByText(/you hand the money back yourself/)).toBeInTheDocument();
    expect(screen.queryByText(/goes back to the member's card/)).not.toBeInTheDocument();
  });
  it("falls back to amount when totalCharged is 0", () => {
    mount(pay({ totalCharged: 0, amount: 95 }));
    expect(amountInput().value).toBe("95.00");
  });
  it("hides the months field when the payment credited none", () => {
    mount(pay({ monthsCredited: 0 }));
    expect(screen.queryByLabelText("Months to take back")).not.toBeInTheDocument();
  });
  it("months over what was credited show an error and disable", async () => {
    mount();
    await userEvent.type(screen.getByLabelText("Months to take back"), "4");
    expect(screen.getByText(/only added 3 months/)).toBeInTheDocument();
    expect(refundButton()).toBeDisabled();
  });

  it("POSTs to the route with numeric amount and takeBackMonths", async () => {
    const { onDone } = mount();
    await userEvent.click(refundButton());
    await waitFor(() => expect(onDone).toHaveBeenCalled(), WAIT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/payments/pay_42/refund");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.amount).toBe(100);
    expect(typeof body.amount).toBe("number");
    expect(body.takeBackMonths).toBe(3);
  });
  it("partial + explicit months are sent", async () => {
    const { onDone } = mount();
    await userEvent.clear(amountInput());
    await userEvent.type(amountInput(), "30");
    await userEvent.type(screen.getByLabelText("Months to take back"), "1");
    await userEvent.type(screen.getByLabelText("Reason (optional)"), "  charged twice ");
    await userEvent.click(refundButton());
    await waitFor(() => expect(onDone).toHaveBeenCalled(), WAIT);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ amount: 30, takeBackMonths: 1, reason: "charged twice" });
  });
  it("partial with no months sends takeBackMonths 0", async () => {
    const { onDone } = mount();
    await userEvent.clear(amountInput());
    await userEvent.type(amountInput(), "30");
    await userEvent.click(refundButton());
    await waitFor(() => expect(onDone).toHaveBeenCalled(), WAIT);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).takeBackMonths).toBe(0);
  });
  it("a second click while the request is in flight does not POST twice", async () => {
    let resolve!: (v: unknown) => void;
    fetchMock.mockReturnValue(new Promise((r) => (resolve = r)));
    mount();
    const btn = refundButton();
    await userEvent.click(btn);
    await userEvent.click(btn);
    await userEvent.click(btn);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Refunding..." })).toBeDisabled();
    resolve(okResponse());
    await waitFor(() => expect(h.success).toHaveBeenCalled(), WAIT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("success calls onDone, closes, and toasts", async () => {
    const { onDone, onOpenChange } = mount();
    await userEvent.click(refundButton());
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), WAIT);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(h.success).toHaveBeenCalledWith("$100.00 refunded", expect.anything());
  });
  it("a warning response shows a warning toast and still calls onDone", async () => {
    fetchMock.mockResolvedValue(okResponse({ refundedCents: 0, warning: "Stripe already showed $5.00", stripeRefundId: null }));
    const { onDone } = mount();
    await userEvent.click(refundButton());
    await waitFor(() => expect(onDone).toHaveBeenCalled(), WAIT);
    expect(h.warning).toHaveBeenCalledWith("Nothing new was refunded", expect.objectContaining({ description: "Stripe already showed $5.00" }));
    expect(h.success).not.toHaveBeenCalled();
  });
  it("server error: onDone NOT called, error toast, dialog stays open, can retry", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: "Stripe did not make the refund: nope" }) });
    const { onDone, onOpenChange } = mount();
    await userEvent.click(refundButton());
    await waitFor(() => expect(h.error).toHaveBeenCalledWith("Stripe did not make the refund: nope"), WAIT);
    expect(onDone).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await waitFor(() => expect(refundButton()).toBeEnabled(), WAIT);
  });
  it("network failure: onDone NOT called, error toast", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    const { onDone } = mount();
    await userEvent.click(refundButton());
    await waitFor(() => expect(h.error).toHaveBeenCalled(), WAIT);
    expect(onDone).not.toHaveBeenCalled();
  });
  it("non-JSON error body (e.g. 502 html): onDone NOT called", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => { throw new Error("bad json"); } });
    const { onDone } = mount();
    await userEvent.click(refundButton());
    await waitFor(() => expect(h.error).toHaveBeenCalled(), WAIT);
    expect(onDone).not.toHaveBeenCalled();
  });
});
