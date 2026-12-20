/**
 * The sponsored tab's server actions: sendSponsorRequest and getSponsoredSetupUrl.
 *
 * These are callable by anyone who can reach the page, so the rules pinned here are
 * about trust:
 *  - who is acting comes from the headers the middleware set after checking the
 *    session, never from the form or from an argument
 *  - no session, no call into the library
 *  - whatever the browser sends is coerced to the nine strings the form has; extra
 *    fields are dropped
 *  - the page is revalidated only when something was actually saved
 *
 * Mocked: next/headers, next/cache and the sponsorship library (it has its own tests).
 * Real: the actions.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  headerValues: {} as Record<string, string>,
  revalidatePath: vi.fn(),
  submitSponsorRequest: vi.fn(),
  createSponsoredSetupUrl: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: async () => ({ get: (name: string) => h.headerValues[name] ?? null }),
}));
vi.mock("next/cache", () => ({ revalidatePath: h.revalidatePath }));
vi.mock("@/lib/sponsorship/portal", () => ({
  submitSponsorRequest: h.submitSponsorRequest,
  createSponsoredSetupUrl: h.createSponsoredSetupUrl,
}));

import { sendSponsorRequest, getSponsoredSetupUrl } from "../actions";
import type { SponsorRequestForm } from "@/lib/sponsorship/request-rules";

const SPONSOR = "sponsor_1";
const ORG = "org_1";

function loggedInAs(memberId: string | null, organizationId: string | null = ORG) {
  h.headerValues = {};
  if (memberId) h.headerValues["x-member-id"] = memberId;
  if (organizationId) h.headerValues["x-organization-id"] = organizationId;
}

function form(o: Partial<SponsorRequestForm> = {}): SponsorRequestForm {
  return {
    firstName: "Zaynab",
    middleName: "Rose",
    lastName: "Quill",
    dateOfBirth: "2015-03-09",
    relationship: "child",
    phone: "(555) 123-4567",
    planId: "3f2b8c1e-5a4d-4b6f-9c3e-1a2b3c4d5e6f",
    billingFrequency: "annual",
    email: "zaynab@example.test",
    note: "hello",
    ...o,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  loggedInAs(SPONSOR);
  h.submitSponsorRequest.mockResolvedValue({ ok: true, requestId: "app_1", name: "Zaynab Quill" });
  h.createSponsoredSetupUrl.mockResolvedValue({ ok: true, url: "https://pay.example.test/s/1" });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ===========================================================================
// sendSponsorRequest
// ===========================================================================
describe("sendSponsorRequest: who is asking", () => {
  it("refuses without a session and never reaches the library", async () => {
    loggedInAs(null);

    const result = await sendSponsorRequest(form());

    expect(result).toMatchObject({ ok: false });
    expect(h.submitSponsorRequest).not.toHaveBeenCalled();
    expect(h.revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses when only the member header is present", async () => {
    loggedInAs(SPONSOR, null);

    expect(await sendSponsorRequest(form())).toMatchObject({ ok: false });
    expect(h.submitSponsorRequest).not.toHaveBeenCalled();
  });

  it("refuses when only the organization header is present", async () => {
    loggedInAs(null, ORG);

    expect(await sendSponsorRequest(form())).toMatchObject({ ok: false });
    expect(h.submitSponsorRequest).not.toHaveBeenCalled();
  });

  it("asks the member to log in again, in words", async () => {
    loggedInAs(null);

    expect(await sendSponsorRequest(form())).toEqual({ ok: false, error: "Please log in again." });
  });

  it("takes the member and organization from the headers, in that order", async () => {
    await sendSponsorRequest(form());

    expect(h.submitSponsorRequest).toHaveBeenCalledTimes(1);
    expect(h.submitSponsorRequest.mock.calls[0][0]).toBe(SPONSOR);
    expect(h.submitSponsorRequest.mock.calls[0][1]).toBe(ORG);
  });

  it("works in whichever organization the headers name", async () => {
    loggedInAs("member_9", "org_9");

    await sendSponsorRequest(form());

    expect(h.submitSponsorRequest.mock.calls[0].slice(0, 2)).toEqual(["member_9", "org_9"]);
  });

  it("cannot be steered to another member or organization by fields on the form", async () => {
    const sneaky = { ...form(), sponsorMemberId: "someone_else", memberId: "someone_else", organizationId: "org_other", "x-member-id": "someone_else" };

    await sendSponsorRequest(sneaky as unknown as SponsorRequestForm);

    expect(h.submitSponsorRequest.mock.calls[0].slice(0, 2)).toEqual([SPONSOR, ORG]);
    const passed = h.submitSponsorRequest.mock.calls[0][2];
    expect(JSON.stringify(passed)).not.toMatch(/someone_else|org_other/);
  });
});

describe("sendSponsorRequest: what is passed on", () => {
  it("passes the ten form fields through as strings", async () => {
    await sendSponsorRequest(form());

    expect(h.submitSponsorRequest.mock.calls[0][2]).toEqual({
      firstName: "Zaynab",
      middleName: "Rose",
      lastName: "Quill",
      dateOfBirth: "2015-03-09",
      relationship: "child",
      phone: "(555) 123-4567",
      planId: "3f2b8c1e-5a4d-4b6f-9c3e-1a2b3c4d5e6f",
      billingFrequency: "annual",
      email: "zaynab@example.test",
      note: "hello",
    });
  });

  it("drops fields the form does not have", async () => {
    const extra = { ...form(), status: "approved", paidMonths: 99, enrollmentFeeStatus: "waived", isAdmin: true };

    await sendSponsorRequest(extra as unknown as SponsorRequestForm);

    expect(Object.keys(h.submitSponsorRequest.mock.calls[0][2]).sort()).toEqual(
      ["billingFrequency", "dateOfBirth", "email", "firstName", "lastName", "middleName", "note", "phone", "planId", "relationship"].sort()
    );
  });

  it("coerces non-string values to strings", async () => {
    const odd = { ...form(), firstName: 123, phone: 5551234567, planId: true } as unknown as SponsorRequestForm;

    await sendSponsorRequest(odd);

    const passed = h.submitSponsorRequest.mock.calls[0][2];
    expect(passed.firstName).toBe("123");
    expect(passed.phone).toBe("5551234567");
    expect(typeof passed.planId).toBe("string");
    for (const value of Object.values(passed)) expect(typeof value).toBe("string");
  });

  it("turns missing and null fields into empty strings, never 'undefined' or 'null'", async () => {
    const sparse = { firstName: "Zaynab", lastName: null, email: undefined } as unknown as SponsorRequestForm;

    await sendSponsorRequest(sparse);

    const passed = h.submitSponsorRequest.mock.calls[0][2];
    expect(passed.lastName).toBe("");
    expect(passed.email).toBe("");
    expect(passed.note).toBe("");
    expect(Object.values(passed)).not.toContain("undefined");
    expect(Object.values(passed)).not.toContain("null");
  });

  it("copes with a form that is missing altogether", async () => {
    await sendSponsorRequest(undefined as unknown as SponsorRequestForm);
    await sendSponsorRequest(null as unknown as SponsorRequestForm);

    for (const call of h.submitSponsorRequest.mock.calls) {
      for (const value of Object.values(call[2])) expect(value).toBe("");
    }
  });

  it("passes a plain-object value as text rather than letting it through as an object", async () => {
    const hostile = { ...form(), firstName: { $ne: "" }, planId: ["a", "b"] } as unknown as SponsorRequestForm;

    await sendSponsorRequest(hostile);

    const passed = h.submitSponsorRequest.mock.calls[0][2];
    expect(typeof passed.firstName).toBe("string");
    expect(typeof passed.planId).toBe("string");
  });
});

describe("sendSponsorRequest: the result", () => {
  it("returns what the library returned, and revalidates the sponsored page, when it worked", async () => {
    const result = await sendSponsorRequest(form());

    expect(result).toEqual({ ok: true, requestId: "app_1", name: "Zaynab Quill" });
    expect(h.revalidatePath).toHaveBeenCalledTimes(1);
    expect(h.revalidatePath).toHaveBeenCalledWith("/portal/sponsored");
  });

  it("returns a refusal untouched, field errors included, and does not revalidate", async () => {
    h.submitSponsorRequest.mockResolvedValue({ ok: false, error: "Please fix the highlighted fields.", fieldErrors: { phone: "Enter a 10-digit phone number." } });

    const result = await sendSponsorRequest(form());

    expect(result).toEqual({ ok: false, error: "Please fix the highlighted fields.", fieldErrors: { phone: "Enter a 10-digit phone number." } });
    expect(h.revalidatePath).not.toHaveBeenCalled();
  });

  it("returns a generic message when the library throws, without leaking the cause", async () => {
    h.submitSponsorRequest.mockRejectedValue(new Error('duplicate key value violates unique constraint "secret_idx"'));

    const result = await sendSponsorRequest(form());

    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toMatch(/secret_idx|duplicate key/);
    expect(h.revalidatePath).not.toHaveBeenCalled();
  });

  it("returns a failure rather than throwing when reading the headers fails", async () => {
    h.headerValues = new Proxy({}, { get: () => { throw new Error("headers unavailable"); } }) as Record<string, string>;

    const result = await sendSponsorRequest(form());

    expect(result).toMatchObject({ ok: false });
    expect(h.submitSponsorRequest).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// getSponsoredSetupUrl
// ===========================================================================
describe("getSponsoredSetupUrl", () => {
  it("refuses without a session and never reaches the library", async () => {
    loggedInAs(null);

    const result = await getSponsoredSetupUrl("ms_kid");

    expect(result).toEqual({ success: false, error: "Not authenticated" });
    expect(h.createSponsoredSetupUrl).not.toHaveBeenCalled();
  });

  it("refuses when the organization header is missing", async () => {
    loggedInAs(SPONSOR, null);

    expect(await getSponsoredSetupUrl("ms_kid")).toMatchObject({ success: false });
    expect(h.createSponsoredSetupUrl).not.toHaveBeenCalled();
  });

  it("asks for the link as the logged-in member, in the logged-in organization", async () => {
    await getSponsoredSetupUrl("ms_kid");

    expect(h.createSponsoredSetupUrl).toHaveBeenCalledTimes(1);
    expect(h.createSponsoredSetupUrl).toHaveBeenCalledWith(SPONSOR, ORG, "ms_kid");
  });

  it("returns the url on success", async () => {
    expect(await getSponsoredSetupUrl("ms_kid")).toEqual({ success: true, url: "https://pay.example.test/s/1" });
  });

  it("returns the library's reason on a refusal", async () => {
    h.createSponsoredSetupUrl.mockResolvedValue({ ok: false, error: "Membership not found" });

    expect(await getSponsoredSetupUrl("ms_kid")).toEqual({ success: false, error: "Membership not found" });
  });

  it.each([["an empty string", ""], ["a number", 42], ["null", null], ["undefined", undefined], ["an object", { id: "ms_kid" }]])(
    "answers 'Membership not found' for %s without calling the library",
    async (_label, value) => {
      const result = await getSponsoredSetupUrl(value as unknown as string);

      expect(result).toEqual({ success: false, error: "Membership not found" });
      expect(h.createSponsoredSetupUrl).not.toHaveBeenCalled();
    }
  );

  it("returns a generic failure when the library throws, without leaking the cause", async () => {
    h.createSponsoredSetupUrl.mockRejectedValue(new Error('relation "secret_table" does not exist'));

    const result = await getSponsoredSetupUrl("ms_kid");

    expect(result.success).toBe(false);
    expect(result.url).toBeUndefined();
    expect(result.error).not.toMatch(/secret_table|relation/);
  });

  it("does not revalidate anything (it only reads)", async () => {
    await getSponsoredSetupUrl("ms_kid");

    expect(h.revalidatePath).not.toHaveBeenCalled();
  });
});
