/**
 * SponsorForm: the portal form a member uses to ask to sponsor someone.
 *
 * Smoke-level, in jsdom. What matters here:
 *  - every field is there
 *  - an empty or wrong form is stopped in the browser with a message under each bad
 *    field, and the server action is NOT called
 *  - the price box only appears once there is a plan and a schedule to price
 *  - a good form calls the server action once with exactly what was typed, and the
 *    server's field errors are shown if it refuses
 *
 * Mocked: the server action, toasts and scrolling. Real: the form and the same
 * checkSponsorRequest the server runs.
 */

import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  sendSponsorRequest: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("../../actions", () => ({ sendSponsorRequest: h.sendSponsorRequest }));
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: vi.fn(), warning: vi.fn() } }));

import { SponsorForm } from "../SponsorForm";
import type { SponsorFormPlan } from "@/lib/sponsorship/portal";

const PLAN_A = "3f2b8c1e-5a4d-4b6f-9c3e-1a2b3c4d5e6f";
const PLAN_B = "7a1b2c3d-5a4d-4b6f-9c3e-1a2b3c4d5e6f";
const TODAY = "2026-12-20";

const byRelationship = (child: number, other: number) => ({ child, parent: other, spouse: other, sibling: other, other });

const familyPlan: SponsorFormPlan = {
  id: PLAN_A,
  name: "Family Plan",
  charge: { monthly: byRelationship(5100, 5200), annual: byRelationship(55600, 56200) },
  enrollmentFeeCents: 10000,
};
const soloPlan: SponsorFormPlan = {
  id: PLAN_B,
  name: "Individual Plan",
  charge: { monthly: byRelationship(3100, 3200) },
  enrollmentFeeCents: 0,
};

function renderForm(o: Partial<React.ComponentProps<typeof SponsorForm>> = {}) {
  return render(
    <SponsorForm
      organizationName="Test Masjid"
      plans={[familyPlan, soloPlan]}
      defaultFrequency="annual"
      cardLabel="VISA ending 4242"
      today={TODAY}
      {...o}
    />
  );
}

beforeAll(() => {
  // jsdom lacks these; Radix Select needs them to open.
  Element.prototype.hasPointerCapture = Element.prototype.hasPointerCapture ?? (() => false);
  Element.prototype.setPointerCapture = Element.prototype.setPointerCapture ?? (() => {});
  Element.prototype.releasePointerCapture = Element.prototype.releasePointerCapture ?? (() => {});
  Element.prototype.scrollIntoView = Element.prototype.scrollIntoView ?? (() => {});
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
});

beforeEach(() => {
  vi.clearAllMocks();
  h.sendSponsorRequest.mockResolvedValue({ ok: true, requestId: "app_1", name: "Zaynab Quill" });
});

async function choose(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement, option: string) {
  await user.click(trigger);
  await user.click(await screen.findByRole("option", { name: option }));
}

describe("SponsorForm: what is on screen", () => {
  it("shows every field", () => {
    renderForm();

    expect(screen.getByLabelText("First name")).toBeInTheDocument();
    expect(screen.getByLabelText(/Middle name/)).toBeInTheDocument();
    expect(screen.getByLabelText("Last name")).toBeInTheDocument();
    expect(screen.getByLabelText("Date of birth")).toBeInTheDocument();
    expect(screen.getByLabelText("Who are they to you?")).toBeInTheDocument();
    expect(screen.getByLabelText("Phone")).toBeInTheDocument();
    expect(screen.getByLabelText(/Their email/)).toBeInTheDocument();
    expect(screen.getByLabelText("Plan")).toBeInTheDocument();
    expect(screen.getByLabelText("How often to pay")).toBeInTheDocument();
    expect(screen.getByLabelText(/Note for the masjid/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit for review" })).toBeInTheDocument();
  });

  it("says nothing is charged today and names the organization", () => {
    renderForm();

    expect(screen.getByText("No charge today.")).toBeInTheDocument();
    expect(screen.getAllByText(/Test Masjid/).length).toBeGreaterThan(0);
  });

  it("limits the date of birth to today and the note to 500 characters", () => {
    renderForm();

    expect(screen.getByLabelText("Date of birth")).toHaveAttribute("max", TODAY);
    expect(screen.getByLabelText(/Note for the masjid/)).toHaveAttribute("maxlength", "500");
  });

  it("starts empty, with nothing chosen when there are several plans", () => {
    renderForm();

    expect(screen.getByLabelText("First name")).toHaveValue("");
    expect(screen.getByLabelText("Plan")).toHaveTextContent("Choose a plan");
    expect(screen.getByLabelText("How often to pay")).toBeDisabled();
    expect(screen.getByLabelText("How often to pay")).toHaveTextContent("Choose a plan first");
  });
});

describe("SponsorForm: the price box", () => {
  it("is not shown while no plan is chosen", () => {
    renderForm();

    expect(screen.queryByText(/Dues:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/enrollment fee/i)).not.toBeInTheDocument();
  });

  it("is shown for the only plan, at the default schedule, with the highest price until a relationship is chosen", () => {
    renderForm({ plans: [familyPlan] });

    expect(screen.getByLabelText("Plan")).toHaveTextContent("Family Plan");
    expect(screen.getByText(/Dues:/)).toHaveTextContent("Dues: $562.00 every year (may be lower once you choose who they are to you).");
  });

  it("falls back to a schedule the only plan offers when the default is not offered", () => {
    renderForm({ plans: [soloPlan], defaultFrequency: "annual" });

    expect(screen.getByLabelText("How often to pay")).toHaveTextContent("Every month");
    expect(screen.getByText(/Dues:/)).toHaveTextContent("$32.00 every month");
  });

  it("shows the enrollment fee only for a plan that has one", () => {
    const { unmount } = renderForm({ plans: [familyPlan] });
    expect(screen.getByText(/one-time enrollment fee of \$100\.00/)).toBeInTheDocument();
    unmount();

    renderForm({ plans: [soloPlan] });
    expect(screen.queryByText(/one-time enrollment fee/)).not.toBeInTheDocument();
  });

  it("says the card on file will be charged when the sponsor has one", () => {
    renderForm({ plans: [familyPlan], cardLabel: "VISA ending 4242" });

    expect(screen.getByText(/charged to your card on file \(VISA ending 4242\)/)).toBeInTheDocument();
  });

  it("says a link to add a card will come when the sponsor has none", () => {
    renderForm({ plans: [familyPlan], cardLabel: null });

    expect(screen.getByText(/link to add a card/)).toBeInTheDocument();
    expect(screen.queryByText(/card on file/)).not.toBeInTheDocument();
  });

  it("drops to the child price once 'My child' is chosen, and the 'may be lower' hint goes", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });

    await choose(user, screen.getByLabelText("Who are they to you?"), "My child");

    const box = screen.getByText(/Dues:/);
    expect(box).toHaveTextContent("Dues: $556.00 every year.");
    expect(box).not.toHaveTextContent("may be lower");
  });

  it("appears once a plan and a schedule are chosen from several plans", async () => {
    const user = userEvent.setup();
    renderForm();

    await choose(user, screen.getByLabelText("Plan"), "Family Plan");
    expect(screen.getByLabelText("How often to pay")).toBeEnabled();
    await choose(user, screen.getByLabelText("How often to pay"), "Every year");

    expect(screen.getByText(/Dues:/)).toHaveTextContent("$562.00 every year");
  });

  // SUSPECTED SOURCE BUG (SponsorForm.tsx choosePlan, lines 93-104, with the frequency <Select> at 326-341):
  // choosePlan() sets billingFrequency to the default schedule in the same update that fills the
  // schedule list. Inside a <form>, Radix Select's hidden native <select> has no <option> for that
  // value yet, so it fires onValueChange("") and wipes the schedule again. The intended behaviour
  // (see the comment in choosePlan) is that the schedule is preselected and the price box shows.
  // Reproduced with the same Select components outside the app: the reset happens only inside a <form>.
  it("preselects the schedule as soon as a plan is chosen from several, and shows the price", async () => {
    const user = userEvent.setup();
    renderForm();

    await choose(user, screen.getByLabelText("Plan"), "Family Plan");

    await waitFor(() => expect(screen.getByLabelText("How often to pay")).toHaveTextContent("Every year"));
    expect(screen.getByText(/Dues:/)).toBeInTheDocument();
  });
});

describe("SponsorForm: submitting an incomplete form", () => {
  it("shows a message under every bad field and does not call the server", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    expect(await screen.findByText("Enter their first name.")).toBeInTheDocument();
    expect(screen.getByText("Enter their last name.")).toBeInTheDocument();
    expect(screen.getByText("Enter their date of birth.")).toBeInTheDocument();
    expect(screen.getByText("Choose how they are related to you.")).toBeInTheDocument();
    expect(screen.getByText("Enter a 10-digit phone number.")).toBeInTheDocument();
    expect(screen.getByText("Choose a plan.")).toBeInTheDocument();
    expect(h.sendSponsorRequest).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledWith("Please fix the highlighted fields.");
  });

  it("marks the bad inputs invalid", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    await waitFor(() => expect(screen.getByLabelText("First name")).toHaveAttribute("aria-invalid", "true"));
    expect(screen.getByLabelText("Last name")).toHaveAttribute("aria-invalid", "true");
  });

  it("clears a field's message as soon as it is edited", async () => {
    const user = userEvent.setup();
    renderForm();
    await user.click(screen.getByRole("button", { name: "Submit for review" }));
    expect(await screen.findByText("Enter their first name.")).toBeInTheDocument();

    await user.type(screen.getByLabelText("First name"), "Z");

    expect(screen.queryByText("Enter their first name.")).not.toBeInTheDocument();
    expect(screen.getByText("Enter their last name.")).toBeInTheDocument();
  });

  it("stops a date of birth in the future", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await user.type(screen.getByLabelText("First name"), "Zaynab");
    await user.type(screen.getByLabelText("Last name"), "Quill");
    await user.type(screen.getByLabelText("Phone"), "5551234567");
    await choose(user, screen.getByLabelText("Who are they to you?"), "My child");
    await user.type(screen.getByLabelText("Date of birth"), "2027-01-01");

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    expect(await screen.findByText("Date of birth cannot be in the future.")).toBeInTheDocument();
    expect(h.sendSponsorRequest).not.toHaveBeenCalled();
  });

  it("stops a malformed email", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await user.type(screen.getByLabelText(/Their email/), "not-an-email");

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    expect(await screen.findByText(/email address does not look right/)).toBeInTheDocument();
    expect(h.sendSponsorRequest).not.toHaveBeenCalled();
  });

  it("formats the phone number as it is typed", async () => {
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText("Phone"), "5551234567");

    expect(screen.getByLabelText("Phone")).toHaveValue("(555) 123-4567");
  });
});

async function fillValidForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("First name"), "  Zaynab ");
  await user.type(screen.getByLabelText("Last name"), "Quill");
  await user.type(screen.getByLabelText("Date of birth"), "2015-03-09");
  await user.type(screen.getByLabelText("Phone"), "5551234567");
  await choose(user, screen.getByLabelText("Who are they to you?"), "My child");
}

describe("SponsorForm: submitting a good form", () => {
  it("calls the server action once with what was typed", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await fillValidForm(user);

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    await waitFor(() => expect(h.sendSponsorRequest).toHaveBeenCalledTimes(1));
    expect(h.sendSponsorRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        firstName: "  Zaynab ",
        lastName: "Quill",
        dateOfBirth: "2015-03-09",
        relationship: "child",
        phone: "(555) 123-4567",
        planId: PLAN_A,
        billingFrequency: "annual",
        email: "",
        note: "",
      })
    );
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("then shows that the request was sent, who for, and that nothing is charged", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await fillValidForm(user);

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    expect(await screen.findByText("Request sent")).toBeInTheDocument();
    expect(screen.getByText(/Your request to sponsor Zaynab Quill is with Test Masjid/)).toBeInTheDocument();
    expect(screen.getByText(/Nothing is charged until they approve/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit for review" })).not.toBeInTheDocument();
  });

  it("offers a way back and a way to sponsor another, which gives back an empty form", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await fillValidForm(user);
    await user.click(screen.getByRole("button", { name: "Submit for review" }));
    await screen.findByText("Request sent");

    expect(screen.getByRole("link", { name: "Back to Sponsored" })).toHaveAttribute("href", "/portal/sponsored");
    await user.click(screen.getByRole("button", { name: "Sponsor another member" }));

    expect(screen.getByLabelText("First name")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Submit for review" })).toBeInTheDocument();
  });

  it("shows the server's field errors and message when it refuses, and keeps what was typed", async () => {
    h.sendSponsorRequest.mockResolvedValue({
      ok: false,
      error: "You already sponsor Zaynab Quill.",
      fieldErrors: { phone: "Enter a 10-digit phone number." },
    });
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await fillValidForm(user);

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("You already sponsor Zaynab Quill."));
    expect(screen.getByText("Enter a 10-digit phone number.")).toBeInTheDocument();
    expect(screen.getByLabelText("First name")).toHaveValue("  Zaynab ");
    expect(screen.queryByText("Request sent")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Submit for review" })).toBeEnabled();
  });

  it("says something went wrong, and lets them try again, when the action throws", async () => {
    h.sendSponsorRequest.mockRejectedValue(new Error("network"));
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await fillValidForm(user);

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Something went wrong. Please try again."));
    expect(screen.getByRole("button", { name: "Submit for review" })).toBeEnabled();
  });

  it("cannot be submitted twice while the first is still on its way", async () => {
    let finish!: (v: unknown) => void;
    h.sendSponsorRequest.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await fillValidForm(user);

    await user.click(screen.getByRole("button", { name: "Submit for review" }));
    const sending = await screen.findByRole("button", { name: /Sending/ });
    expect(sending).toBeDisabled();
    await user.click(sending);

    expect(h.sendSponsorRequest).toHaveBeenCalledTimes(1);
    finish({ ok: true, requestId: "app_1", name: "Zaynab Quill" });
    await screen.findByText("Request sent");
  });

  it("passes the optional fields along when they are filled in", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan] });
    await fillValidForm(user);
    await user.type(screen.getByLabelText(/Middle name/), "Rose");
    await user.type(screen.getByLabelText(/Their email/), "zaynab@example.test");
    await user.type(screen.getByLabelText(/Note for the masjid/), "Was a member before.");

    await user.click(screen.getByRole("button", { name: "Submit for review" }));

    await waitFor(() => expect(h.sendSponsorRequest).toHaveBeenCalledTimes(1));
    expect(h.sendSponsorRequest.mock.calls[0][0]).toMatchObject({
      middleName: "Rose",
      email: "zaynab@example.test",
      note: "Was a member before.",
    });
  });
});

describe("SponsorForm: choosing a different plan", () => {
  // Once a schedule list already exists the switch works: the option being moved to is already registered.
  it("keeps the chosen schedule when the new plan offers it, and falls back to one it does offer when not", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan, soloPlan] });

    await choose(user, screen.getByLabelText("Plan"), "Family Plan");
    await choose(user, screen.getByLabelText("How often to pay"), "Every year");
    expect(screen.getByText(/Dues:/)).toHaveTextContent("$562.00 every year");

    // The individual plan is monthly only: the schedule must fall back to monthly.
    await choose(user, screen.getByLabelText("Plan"), "Individual Plan");

    await waitFor(() => expect(screen.getByLabelText("How often to pay")).toHaveTextContent("Every month"));
    expect(screen.getByText(/Dues:/)).toHaveTextContent("$32.00 every month");
  });

  it("at least lets them pick a schedule the new plan offers by hand", async () => {
    const user = userEvent.setup();
    renderForm({ plans: [familyPlan, soloPlan] });

    await choose(user, screen.getByLabelText("Plan"), "Individual Plan");
    await choose(user, screen.getByLabelText("How often to pay"), "Every month");

    expect(screen.getByText(/Dues:/)).toHaveTextContent("$32.00 every month");
  });
});
