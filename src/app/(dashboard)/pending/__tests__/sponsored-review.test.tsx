/**
 * SponsoredReview: the admin's review sheet for a request a member made to sponsor someone.
 *
 * Smoke-level, in jsdom, with fetch faked. What matters here:
 *  - it asks the server what approval would do (sponsor-preview) and shows the answer
 *  - when the plan cannot be approved, the reason is shown and Approve is disabled
 *  - the money wording matches the route: "nothing is charged today" vs "charged right away"
 *    vs "a payment link is emailed"
 *  - Approve saves the review values first, then approves, and reports warnings
 *
 * Mocked: fetch and toasts. Real: the component.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: h.toastSuccess, warning: h.toastWarning, error: h.toastError } }));

import { SponsoredReview } from "../sponsored-review";
import type { ReturningApplicationWithPlan } from "@/lib/types";
import type { SponsoredApprovalPreview } from "@/lib/sponsorship/approve-request";

const WAIT = { timeout: 4000 };

function application(o: Record<string, unknown> = {}): ReturningApplicationWithPlan {
  return {
    id: "app_1",
    organizationId: "org_1",
    status: "pending",
    kind: "sponsored",
    firstName: "Zaynab",
    middleName: null,
    lastName: "Quill",
    email: null,
    phone: "+15551230000",
    address: { street: "", city: "", state: "", zip: "" },
    spouseName: null,
    children: [],
    emergencyContact: { name: "Sam Sponsor", phone: "+15559990000" },
    preferredLanguage: "en",
    planId: "plan_1",
    billingFrequency: "annual",
    paidMonths: 0,
    enrollmentFeeStatus: "unpaid",
    smsOptedInAt: null,
    reviewedBy: null,
    reviewedAt: null,
    adminNotes: null,
    memberId: null,
    membershipId: null,
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
    sponsorMemberId: "sponsor_1",
    payerRelationship: "child",
    dateOfBirth: "2015-03-09",
    sponsorNote: null,
    paidThrough: null,
    plan: { id: "plan_1", name: "Family Plan", enrollmentFee: 100, pricing: { monthly: 50, biannual: 290, annual: 550 } },
    ...o,
  } as unknown as ReturningApplicationWithPlan;
}

const noArrears = { owedMonths: 0, arrearsMonths: 0, waivedMonths: 0, periodLabel: "", chargeAmountCents: 0, monthlyChargeCents: 5200 };

function cardPlan(o: Record<string, unknown> = {}) {
  return {
    ok: true,
    route: "card_on_file",
    linkReason: null,
    nextPaymentDue: null,
    billingDay: null,
    billingFrequency: "annual",
    duesChargeCents: 56200,
    firstChargeOn: null,
    enrollmentFeeChargeCents: 0,
    arrears: noArrears,
    dueNowCents: 56200,
    ...o,
  };
}

function linkPlan(o: Record<string, unknown> = {}) {
  return cardPlan({ route: "payment_link", linkReason: "no_card", ...o });
}

function previewOf(plan: unknown, o: Record<string, unknown> = {}): SponsoredApprovalPreview {
  return {
    plan,
    sponsor: { id: "sponsor_1", name: "Sam Sponsor", email: "sam.sponsor@example.test", hasCard: true, cardLabel: "VISA ending 4242" },
    emailInUse: false,
    invitesMember: false,
    agreementGoesTo: "sponsor",
    possibleDuplicates: [],
    ...o,
  } as unknown as SponsoredApprovalPreview;
}

const reply = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const fetchMock = vi.fn();
let previewReply: () => Promise<unknown>;

function servePreview(preview: SponsoredApprovalPreview) {
  previewReply = async () => reply({ success: true, preview });
}

function renderReview(app = application(), o: { busy?: boolean } = {}) {
  const onDone = vi.fn();
  const onDelete = vi.fn();
  render(<SponsoredReview app={app} onDone={onDone} onDelete={onDelete} busy={o.busy ?? false} />);
  return { onDone, onDelete };
}

const previewCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/sponsor-preview"));
const lastPreviewUrl = () => new URL(String(previewCalls().at(-1)![0]), "https://app.example.test");

const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  // The sheet waits 350ms after the last keystroke before asking the server. That wait is not
  // what these tests are about, so it is skipped; every other timer runs at its real speed.
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
    realSetTimeout(fn as () => void, ms === 350 ? 0 : ms, ...args)) as unknown as typeof setTimeout);
  servePreview(previewOf(cardPlan()));
  fetchMock.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (String(url).includes("/sponsor-preview")) return previewReply();
    if (String(url).endsWith("/approve")) return reply({ success: true, sponsored: { autoPayStarted: true, paymentLinkSent: false, warnings: [] } });
    return reply({ success: true });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The <p> whose whole text matches (the money wording has <strong> pieces inside it). */
const paragraph = (pattern: RegExp) =>
  screen.findByText((_content, el) => el?.tagName === "P" && pattern.test(el.textContent ?? ""), {}, WAIT);

const approveButton = () => screen.getByRole("button", { name: /Approv/ });

// ===========================================================================
describe("SponsoredReview: asking the server", () => {
  it("fetches the sponsor preview for this application", async () => {
    renderReview();

    await waitFor(() => expect(previewCalls()).toHaveLength(1), WAIT);
    const url = lastPreviewUrl();
    expect(url.pathname).toBe("/api/returning-applications/app_1/sponsor-preview");
  });

  it("sends the review values: paid-through empty for a new request, and the fee status", async () => {
    renderReview(application({ enrollmentFeeStatus: "unpaid", paidThrough: null }));

    await waitFor(() => expect(previewCalls()).toHaveLength(1), WAIT);
    expect(lastPreviewUrl().searchParams.get("paidThrough")).toBe("");
    expect(lastPreviewUrl().searchParams.get("enrollmentFeeStatus")).toBe("unpaid");
  });

  it("starts from the saved values on the request", async () => {
    renderReview(application({ paidThrough: "2026-12-31", enrollmentFeeStatus: "waived" }));

    await waitFor(() => expect(previewCalls()).toHaveLength(1), WAIT);
    expect(lastPreviewUrl().searchParams.get("paidThrough")).toBe("2026-12-31");
    expect(lastPreviewUrl().searchParams.get("enrollmentFeeStatus")).toBe("waived");
    expect(screen.getByLabelText("Dues paid through")).toHaveValue("2026-12-31");
  });

  it("asks again, with the new value, when the admin waives the enrollment fee", async () => {
    const user = userEvent.setup();
    renderReview();
    await waitFor(() => expect(previewCalls()).toHaveLength(1), WAIT);

    await user.click(screen.getByRole("checkbox"));

    await waitFor(() => expect(previewCalls()).toHaveLength(2), WAIT);
    expect(lastPreviewUrl().searchParams.get("enrollmentFeeStatus")).toBe("waived");
  });

  it("asks again, with the date, when the admin sets paid-through", async () => {
    const user = userEvent.setup();
    renderReview();
    await waitFor(() => expect(previewCalls()).toHaveLength(1), WAIT);

    await user.type(screen.getByLabelText("Dues paid through"), "2026-12-31");

    await waitFor(() => expect(lastPreviewUrl().searchParams.get("paidThrough")).toBe("2026-12-31"), WAIT);
  });

  it("ignores an answer that arrives late for values the admin has already changed", async () => {
    const user = userEvent.setup();
    let releaseFirst!: () => void;
    let call = 0;
    previewReply = () => {
      call += 1;
      if (call === 1) {
        // The first question is slow, and by the time it answers the admin has moved on.
        return new Promise((resolve) => {
          releaseFirst = () => resolve(reply({ success: true, preview: previewOf(cardPlan(), { sponsor: { id: "old", name: "Stale Sponsor", email: null, hasCard: true, cardLabel: "VISA ending 0000" } }) }));
        });
      }
      return Promise.resolve(reply({ success: true, preview: previewOf(cardPlan()) }));
    };
    renderReview();
    await waitFor(() => expect(previewCalls()).toHaveLength(1), WAIT);

    await user.click(screen.getByRole("checkbox"));
    await screen.findByRole("link", { name: "Sam Sponsor" }, WAIT);
    releaseFirst();
    await new Promise((r) => setTimeout(r, 50));

    expect(screen.getByRole("link", { name: "Sam Sponsor" })).toBeInTheDocument();
    expect(screen.queryByText("Stale Sponsor")).not.toBeInTheDocument();
  });

  it("does not ask the server at all for a request that is no longer pending", async () => {
    renderReview(application({ status: "approved", memberId: "member_9", paidThrough: "2026-12-31" }));

    await new Promise((r) => setTimeout(r, 500));

    expect(previewCalls()).toHaveLength(0);
  });
});

describe("SponsoredReview: who is asking", () => {
  it("says only 'a member' until the server answers, then names the sponsor with a link to them", async () => {
    renderReview();

    expect(screen.getByText(/A member is asking to sponsor Zaynab Quill/)).toBeInTheDocument();
    const link = await screen.findByRole("link", { name: "Sam Sponsor" }, WAIT);

    expect(link).toHaveAttribute("href", "/members/sponsor_1");
    expect(screen.getByText(/is asking to sponsor Zaynab Quill \(their child\)/)).toBeInTheDocument();
  });

  it("shows the sponsor's email and card", async () => {
    renderReview();

    expect(await screen.findByText("sam.sponsor@example.test", {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText("VISA ending 4242")).toBeInTheDocument();
  });

  it("shows None when the sponsor has no card or email", async () => {
    servePreview(previewOf(linkPlan(), { sponsor: { id: "sponsor_1", name: "Sam Sponsor", email: null, hasCard: false, cardLabel: null } }));
    renderReview();

    await screen.findByRole("link", { name: "Sam Sponsor" }, WAIT);
    expect(screen.getAllByText("None").length).toBeGreaterThanOrEqual(2);
  });

  it("shows the request itself: date of birth, phone, plan, billing and the sponsor's note", async () => {
    renderReview(application({ sponsorNote: "Was a member before." }));

    expect(screen.getByText("March 9, 2015")).toBeInTheDocument();
    expect(screen.getByText("(555) 123-0000")).toBeInTheDocument();
    expect(screen.getByText("Family Plan")).toBeInTheDocument();
    expect(screen.getByText("annual")).toBeInTheDocument();
    expect(screen.getByText("Was a member before.")).toBeInTheDocument();
    await screen.findByRole("link", { name: "Sam Sponsor" }, WAIT);
  });

  it("warns about a member who is already on file with the same name", async () => {
    servePreview(previewOf(cardPlan(), { possibleDuplicates: [{ memberId: "member_7", name: "Zaynab Quill" }] }));
    renderReview();

    expect(await screen.findByText(/already on file/, {}, WAIT)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Zaynab Quill" })).toHaveAttribute("href", "/members/member_7");
  });
});

describe("SponsoredReview: when approval cannot go ahead", () => {
  it("shows the planner's error and disables Approve", async () => {
    servePreview(previewOf({ ok: false, error: "The sponsor's own membership is cancelled." }));
    renderReview();

    expect(await screen.findByText("The sponsor's own membership is cancelled.", {}, WAIT)).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
  });

  it("shows the server's error and disables Approve when the preview request fails", async () => {
    previewReply = async () => reply({ error: "Application not found" }, 404);
    renderReview();

    expect(await screen.findByText("Application not found", {}, WAIT)).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
  });

  it("falls back to a generic message when the server gave none", async () => {
    previewReply = async () => reply({}, 500);
    renderReview();

    expect(await screen.findByText("Could not load what approval will do.", {}, WAIT)).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
  });

  it("shows the same generic message when the request itself fails", async () => {
    previewReply = async () => {
      throw new Error("network");
    };
    renderReview();

    expect(await screen.findByText("Could not load what approval will do.", {}, WAIT)).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
  });

  it("cannot be approved before the preview has arrived", () => {
    previewReply = () => new Promise(() => {});
    renderReview();

    expect(screen.getByText("Working it out...")).toBeInTheDocument();
    expect(approveButton()).toBeDisabled();
  });

  it("cannot be approved while the page is busy", async () => {
    renderReview(application(), { busy: true });

    await screen.findByRole("link", { name: "Sam Sponsor" }, WAIT);
    expect(approveButton()).toBeDisabled();
  });

  it("can be approved once a good preview is in", async () => {
    renderReview();

    await waitFor(() => expect(approveButton()).toBeEnabled(), WAIT);
  });
});

describe("SponsoredReview: the 'On approval' wording", () => {
  it("card on file with a first-charge date: nothing is charged today, then the date and amount", async () => {
    servePreview(previewOf(cardPlan({ firstChargeOn: "2027-01-01", dueNowCents: 0, nextPaymentDue: "2027-01-01" })));
    renderReview(application({ paidThrough: "2026-12-31" }));

    const text = await paragraph(/Nothing is charged today/);

    expect(text).toHaveTextContent("The sponsor's card (VISA ending 4242) is charged $562.00 on January 1, 2027, then every year.");
    expect(screen.queryByText(/right away/)).not.toBeInTheDocument();
  });

  it("card on file with no deferral: charged right away", async () => {
    servePreview(previewOf(cardPlan({ firstChargeOn: null })));
    renderReview();

    const text = await paragraph(/right away/);

    expect(text).toHaveTextContent("The sponsor's card (VISA ending 4242) is charged $562.00 right away, then every year.");
    expect(screen.queryByText(/Nothing is charged today/)).not.toBeInTheDocument();
  });

  it("payment link because they have no card: names the sponsor, the total, and says why", async () => {
    servePreview(previewOf(linkPlan({ dueNowCents: 56200 }), { sponsor: { id: "sponsor_1", name: "Sam Sponsor", email: "sam@example.test", hasCard: false, cardLabel: null } }));
    renderReview();

    const text = await paragraph(/Nothing is charged automatically/);

    expect(text).toHaveTextContent("Sam Sponsor is emailed a payment link for $562.00 (they have no card on file).");
    expect(screen.getByText((_c, el) => el?.tagName === "LI" && el.textContent === "Regular dues: $562.00 every year, starting when they pay")).toBeInTheDocument();
  });

  it("payment link with an enrollment fee and past dues: itemises them", async () => {
    servePreview(
      previewOf(
        linkPlan({
          linkReason: "enrollment_fee",
          enrollmentFeeChargeCents: 10000,
          arrears: { owedMonths: 11, arrearsMonths: 11, waivedMonths: 0, periodLabel: "Jan – Nov 2026", chargeAmountCents: 57200, monthlyChargeCents: 5200 },
          dueNowCents: 10000 + 57200 + 56200,
        })
      )
    );
    renderReview();

    expect(await screen.findByText((_c, el) => el?.tagName === "LI" && el.textContent === "Enrollment fee: $100.00", {}, WAIT)).toBeInTheDocument();
    expect(screen.getByText((_c, el) => el?.tagName === "LI" && el.textContent === "Past dues: 11 months (Jan – Nov 2026), $572.00")).toBeInTheDocument();
    expect(screen.getByText("$1,234.00")).toBeInTheDocument(); // 100 + 572 + 562, the total in the sentence
  });

  it("payment link for a single month of past dues says 'month', not 'months'", async () => {
    servePreview(
      previewOf(
        linkPlan({
          linkReason: "past_dues",
          arrears: { owedMonths: 1, arrearsMonths: 1, waivedMonths: 0, periodLabel: "Nov 2026", chargeAmountCents: 5200, monthlyChargeCents: 5200 },
        })
      )
    );
    renderReview();

    expect(await screen.findByText((_c, el) => el?.tagName === "LI" && /^Past dues: 1 month \(Nov 2026\), \$52\.00$/.test(el.textContent ?? ""), {}, WAIT)).toBeInTheDocument();
  });

  it("payment link with nothing due now: 'to save a card', and the first-dues date", async () => {
    servePreview(previewOf(linkPlan({ firstChargeOn: "2027-01-01", dueNowCents: 0 })));
    renderReview();

    const text = await paragraph(/Nothing is charged automatically/);

    expect(text).toHaveTextContent("is emailed a payment link to save a card");
    expect(screen.getByText((_c, el) => el?.tagName === "LI" && /starting January 1, 2027$/.test(el.textContent ?? ""))).toBeInTheDocument();
  });

  it.each([
    ["member", "The agreement is emailed to Zaynab to sign."],
    ["sponsor", "The agreement is emailed to the sponsor to sign on Zaynab's behalf."],
    ["nobody", "Nobody has an email for the agreement; it will need to be signed on paper."],
  ])("says where the agreement goes: %s", async (agreementGoesTo, expected) => {
    servePreview(previewOf(cardPlan(), { agreementGoesTo }));
    renderReview();

    expect(await screen.findByText(new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), {}, WAIT)).toBeInTheDocument();
  });

  it("says a portal invite goes to the member's own email", async () => {
    servePreview(previewOf(cardPlan(), { agreementGoesTo: "member", invitesMember: true }));
    renderReview(application({ email: "zaynab@example.test" }));

    expect(await screen.findByText(/Zaynab gets a portal invite at zaynab@example\.test/, {}, WAIT)).toBeInTheDocument();
  });

  it("says no login is created when the email already belongs to another member", async () => {
    servePreview(previewOf(cardPlan(), { emailInUse: true }));
    renderReview(application({ email: "taken@example.test" }));

    expect(await screen.findByText(/taken@example\.test already belongs to another member, so no login is created/, {}, WAIT)).toBeInTheDocument();
  });

  it("says no login is created when there is no email", async () => {
    renderReview();

    expect(await screen.findByText(/No login is created for them/, {}, WAIT)).toBeInTheDocument();
  });
});

describe("SponsoredReview: approving", () => {
  async function approve(user: ReturnType<typeof userEvent.setup>) {
    await waitFor(() => expect(approveButton()).toBeEnabled(), WAIT);
    await user.click(approveButton());
  }

  const callsTo = (suffix: string, method?: string) =>
    fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith(suffix) && (method ? init?.method === method : true));

  it("saves the review values first, then approves, then reports and closes", async () => {
    const user = userEvent.setup();
    const { onDone } = renderReview(application({ paidMonths: 3, enrollmentFeeStatus: "unpaid", paidThrough: "2026-12-31" }));

    await approve(user);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), WAIT);
    const put = callsTo("/api/returning-applications/app_1", "PUT");
    expect(put).toHaveLength(1);
    expect(JSON.parse(put[0][1].body)).toEqual({ paidMonths: 3, enrollmentFeeStatus: "unpaid", paidThrough: "2026-12-31" });
    expect(callsTo("/approve", "POST")).toHaveLength(1);
    const order = fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${String(url).replace(/\?.*/, "")}`);
    expect(order.indexOf("PUT /api/returning-applications/app_1")).toBeLessThan(order.indexOf("POST /api/returning-applications/app_1/approve"));
    expect(h.toastSuccess).toHaveBeenCalledWith("Request approved", { description: "Member created and auto-pay started on the sponsor's card." });
  });

  it("sends the edited values: waived fee, and no date as null", async () => {
    const user = userEvent.setup();
    renderReview(application({ enrollmentFeeStatus: "unpaid", paidThrough: null }));
    await waitFor(() => expect(approveButton()).toBeEnabled(), WAIT);
    await user.click(screen.getByRole("checkbox"));
    await waitFor(() => expect(previewCalls()).toHaveLength(2), WAIT);
    await waitFor(() => expect(approveButton()).toBeEnabled(), WAIT);

    await user.click(approveButton());

    await waitFor(() => expect(callsTo("/approve", "POST")).toHaveLength(1), WAIT);
    expect(JSON.parse(callsTo("/api/returning-applications/app_1", "PUT")[0][1].body)).toEqual({
      paidMonths: 0,
      enrollmentFeeStatus: "waived",
      paidThrough: null,
    });
  });

  it("does not approve when saving the review values fails, and says why", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).includes("/sponsor-preview")) return previewReply();
      if (init?.method === "PUT") return reply({ error: "Pick a date where the next day is the 1st to the 28th" }, 400);
      return reply({ success: true });
    });
    const user = userEvent.setup();
    const { onDone } = renderReview();

    await approve(user);

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Pick a date where the next day is the 1st to the 28th"), WAIT);
    expect(callsTo("/approve", "POST")).toHaveLength(0);
    expect(onDone).not.toHaveBeenCalled();
  });

  it("tells the admin and closes when another admin already handled it (409)", async () => {
    fetchMock.mockImplementation(async (url: string, init?: { method?: string }) => {
      if (String(url).includes("/sponsor-preview")) return previewReply();
      if (String(url).endsWith("/approve")) return reply({ error: "Application has already been processed" }, 409);
      return reply({ success: true });
    });
    const user = userEvent.setup();
    const { onDone } = renderReview();

    await approve(user);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), WAIT);
    expect(h.toastError).toHaveBeenCalledWith("Application has already been processed");
  });

  it("shows the error and stays open when approval fails", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/sponsor-preview")) return previewReply();
      if (String(url).endsWith("/approve")) return reply({ error: "Stripe is not configured" }, 503);
      return reply({ success: true });
    });
    const user = userEvent.setup();
    const { onDone } = renderReview();

    await approve(user);

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Stripe is not configured"), WAIT);
    expect(onDone).not.toHaveBeenCalled();
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it("reports warnings as a warning, not a success", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/sponsor-preview")) return previewReply();
      if (String(url).endsWith("/approve")) {
        return reply({ success: true, sponsored: { autoPayStarted: false, paymentLinkSent: true, warnings: ["The agreement email was not sent."] } });
      }
      return reply({ success: true });
    });
    const user = userEvent.setup();
    const { onDone } = renderReview();

    await approve(user);

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), WAIT);
    expect(h.toastWarning).toHaveBeenCalledTimes(1);
    expect(h.toastWarning.mock.calls[0][1].description).toMatch(/payment link/);
    expect(h.toastWarning.mock.calls[0][1].description).toMatch(/agreement email was not sent/);
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it("says a payment link went out when that is what happened", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/sponsor-preview")) return previewReply();
      if (String(url).endsWith("/approve")) return reply({ success: true, sponsored: { autoPayStarted: false, paymentLinkSent: true, warnings: [] } });
      return reply({ success: true });
    });
    const user = userEvent.setup();
    renderReview();

    await approve(user);

    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith("Request approved", { description: "Member created. The sponsor was emailed a payment link." }), WAIT);
  });
});

describe("SponsoredReview: other buttons and read-only view", () => {
  it("Delete calls onDelete, and is disabled while the page is busy", async () => {
    const user = userEvent.setup();
    const { onDelete } = renderReview();
    await waitFor(() => expect(approveButton()).toBeEnabled(), WAIT);

    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("Delete is disabled when busy", async () => {
    renderReview(application(), { busy: true });

    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    await screen.findByRole("link", { name: "Sam Sponsor" }, WAIT);
  });

  it("an approved request is read-only, with the saved values and a link to the member", () => {
    renderReview(application({ status: "approved", memberId: "member_9", paidThrough: "2026-12-31", paidMonths: 6, enrollmentFeeStatus: "waived" }));

    expect(screen.queryByRole("button", { name: /Approv/ })).not.toBeInTheDocument();
    expect(screen.getByText("December 31, 2026")).toBeInTheDocument();
    expect(screen.getByText("6")).toBeInTheDocument();
    expect(screen.getByText("waived")).toBeInTheDocument();
    expect(screen.getByText("Approved")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open member page" })).toHaveAttribute("href", "/members/member_9");
  });

  it("a deleted (rejected) request is read-only too, with no link to a member", () => {
    renderReview(application({ status: "rejected" }));

    expect(screen.queryByRole("button", { name: /Approv/ })).not.toBeInTheDocument();
    expect(screen.getByText("Deleted")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open member page" })).not.toBeInTheDocument();
  });
});
