/**
 * The start-auto-pay lock: one atomic UPDATE per attempt, so two requests that
 * land together cannot both create a subscription (and charge a sponsor twice).
 *
 * The atomicity itself lives in Postgres. These tests pin what this module sends
 * to it and how it reads the answer: which rows a claim is allowed to match, when
 * it falls back to taking over a stale lock, and that releasing never throws.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { claimAutoPayStart, releaseAutoPayClaim, CLAIM_TTL_MS } from "../autopay-claim";

// ---------------------------------------------------------------------------
// Fake Supabase client: records every chained call, answers from a queue
// ---------------------------------------------------------------------------
type Result = { data: Array<{ id: string }> | null; error: { message: string } | null };
type Call = [method: string, args: unknown[]];

interface RecordedQuery {
  table: string;
  calls: Call[];
}

function fakeClient(results: Array<Result | Error>) {
  const queries: RecordedQuery[] = [];
  const queue = [...results];

  function chain(recorded: RecordedQuery) {
    const q: Record<string, unknown> = {};
    for (const method of ["update", "eq", "is", "lt", "select"]) {
      q[method] = (...args: unknown[]) => {
        recorded.calls.push([method, args]);
        return q;
      };
    }
    // Awaiting the chain runs the query and takes the next queued answer.
    q.then = (resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) => {
      const next = queue.shift();
      if (!next) return reject(new Error("fakeClient: no result queued for this query"));
      return next instanceof Error ? reject(next) : resolve(next);
    };
    return q;
  }

  const client = {
    from: (table: string) => {
      const recorded: RecordedQuery = { table, calls: [] };
      queries.push(recorded);
      return chain(recorded);
    },
  } as unknown as SupabaseClient;

  return { client, queries, remaining: () => queue.length };
}

const row = (id = "m1"): Result => ({ data: [{ id }], error: null });
const noRows: Result = { data: [], error: null };
const failed = (message = "boom"): Result => ({ data: null, error: { message } });

const callsOf = (q: RecordedQuery, method: string) => q.calls.filter(([m]) => m === method).map(([, args]) => args);

const NOW = new Date("2026-12-20T20:00:00.000Z");

// ---------------------------------------------------------------------------
// claimAutoPayStart
// ---------------------------------------------------------------------------
describe("claimAutoPayStart", () => {
  it("returns true on a fresh claim without trying the stale takeover", async () => {
    const { client, queries } = fakeClient([row()]);

    await expect(claimAutoPayStart("m1", client, NOW)).resolves.toBe(true);

    expect(queries).toHaveLength(1);
  });

  it("returns true when the fresh claim finds nothing but the stale takeover gets the row", async () => {
    const { client, queries } = fakeClient([noRows, row()]);

    await expect(claimAutoPayStart("m1", client, NOW)).resolves.toBe(true);

    expect(queries).toHaveLength(2);
  });

  it("returns false when another request holds a live claim (both queries match nothing)", async () => {
    const { client, queries } = fakeClient([noRows, noRows]);

    await expect(claimAutoPayStart("m1", client, NOW)).resolves.toBe(false);

    expect(queries).toHaveLength(2);
  });

  it("treats a null data answer as no rows", async () => {
    const { client } = fakeClient([{ data: null, error: null }, { data: null, error: null }]);

    await expect(claimAutoPayStart("m1", client, NOW)).resolves.toBe(false);
  });

  it("throws the error from the fresh query and never tries the takeover", async () => {
    const { client, queries } = fakeClient([failed("fresh failed"), row()]);

    await expect(claimAutoPayStart("m1", client, NOW)).rejects.toMatchObject({ message: "fresh failed" });

    expect(queries).toHaveLength(1);
  });

  it("throws the error from the stale takeover query", async () => {
    const { client } = fakeClient([noRows, failed("stale failed")]);

    await expect(claimAutoPayStart("m1", client, NOW)).rejects.toMatchObject({ message: "stale failed" });
  });

  describe("the fresh query", () => {
    it("updates only this membership's row, and only when it has no subscription and no claim", async () => {
      const { client, queries } = fakeClient([row()]);

      await claimAutoPayStart("m1", client, NOW);

      const [fresh] = queries;
      expect(fresh.table).toBe("memberships");
      expect(callsOf(fresh, "update")).toEqual([[{ autopay_start_claimed_at: NOW.toISOString() }]]);
      expect(callsOf(fresh, "eq")).toEqual([["id", "m1"]]);
      expect(callsOf(fresh, "is")).toEqual([
        ["stripe_subscription_id", null],
        ["autopay_start_claimed_at", null],
      ]);
      expect(callsOf(fresh, "lt")).toEqual([]);
    });

    it("asks for the row back, so an empty answer means the claim was not won", async () => {
      const { client, queries } = fakeClient([row()]);

      await claimAutoPayStart("m1", client, NOW);

      expect(callsOf(queries[0], "select")).toEqual([["id"]]);
    });
  });

  describe("the stale takeover query", () => {
    it("takes over only a claim older than CLAIM_TTL_MS before `now`", async () => {
      const { client, queries } = fakeClient([noRows, row()]);

      await claimAutoPayStart("m1", client, NOW);

      const stale = queries[1];
      const cutoff = new Date(NOW.getTime() - CLAIM_TTL_MS).toISOString();
      expect(callsOf(stale, "lt")).toEqual([["autopay_start_claimed_at", cutoff]]);
    });

    it("still requires the membership to have no subscription, and re-stamps the claim", async () => {
      const { client, queries } = fakeClient([noRows, row()]);

      await claimAutoPayStart("m1", client, NOW);

      const stale = queries[1];
      expect(stale.table).toBe("memberships");
      expect(callsOf(stale, "update")).toEqual([[{ autopay_start_claimed_at: NOW.toISOString() }]]);
      expect(callsOf(stale, "eq")).toEqual([["id", "m1"]]);
      expect(callsOf(stale, "is")).toEqual([["stripe_subscription_id", null]]);
      expect(callsOf(stale, "select")).toEqual([["id"]]);
    });

    it("moves the cutoff with `now`, not with the wall clock", async () => {
      const later = new Date("2027-03-01T08:15:30.250Z");
      const { client, queries } = fakeClient([noRows, noRows]);

      await claimAutoPayStart("m1", client, later);

      expect(callsOf(queries[1], "lt")).toEqual([
        ["autopay_start_claimed_at", new Date(later.getTime() - CLAIM_TTL_MS).toISOString()],
      ]);
    });
  });

  it("uses the current time when no `now` is given", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(NOW);
      const { client, queries } = fakeClient([noRows, noRows]);

      await claimAutoPayStart("m1", client);

      expect(callsOf(queries[0], "update")).toEqual([[{ autopay_start_claimed_at: NOW.toISOString() }]]);
      expect(callsOf(queries[1], "lt")).toEqual([
        ["autopay_start_claimed_at", new Date(NOW.getTime() - CLAIM_TTL_MS).toISOString()],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a live claim for a positive amount of time", () => {
    expect(CLAIM_TTL_MS).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// releaseAutoPayClaim
// ---------------------------------------------------------------------------
describe("releaseAutoPayClaim", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("clears the claim on that membership only", async () => {
    const { client, queries } = fakeClient([{ data: null, error: null }]);

    await releaseAutoPayClaim("m1", client);

    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe("memberships");
    expect(callsOf(queries[0], "update")).toEqual([[{ autopay_start_claimed_at: null }]]);
    expect(callsOf(queries[0], "eq")).toEqual([["id", "m1"]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("does not throw when the update returns an error, and logs it", async () => {
    const { client } = fakeClient([failed("release failed")]);

    await expect(releaseAutoPayClaim("m1", client)).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain("m1");
  });

  it("does not throw when the query itself rejects", async () => {
    const { client } = fakeClient([new Error("network down")]);

    await expect(releaseAutoPayClaim("m1", client)).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("does not throw when the client throws before a query is built", async () => {
    const client = {
      from: () => {
        throw new Error("client exploded");
      },
    } as unknown as SupabaseClient;

    await expect(releaseAutoPayClaim("m1", client)).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});
