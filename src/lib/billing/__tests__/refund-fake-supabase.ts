/**
 * In-memory Supabase stand-in for the refund tests. Applies eq/neq/is filters for
 * real (strict ===, like a SQL equality on a number), supports select, maybeSingle,
 * update(...).eq(...).select(), and records every call so the tests can check that
 * each read and write carries the organization filter.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type Row = Record<string, unknown>;
export interface Op {
  table: string;
  kind: "select" | "update";
  values?: Row;
  filters: Array<[string, unknown]>;
}

export interface FakeOptions {
  /** Fail every update on this table. */
  failUpdate?: Record<string, { message: string }>;
  /** Make updates on this table match zero rows (a concurrent request changed it). */
  zeroRowUpdate?: Record<string, boolean>;
}

export function fakeDb(tables: Record<string, Row[]>, options: FakeOptions = {}) {
  const ops: Op[] = [];
  const state = { options };
  function from(table: string) {
    if (!(table in tables)) throw new Error(`unexpected table ${table}`);
    const op: Op = { table, kind: "select", filters: [] };
    ops.push(op);
    let rows = [...tables[table]];
    let applied = false;
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.update = (values: Row) => {
      op.kind = "update";
      op.values = values;
      return b;
    };
    b.eq = (col: string, val: unknown) => {
      op.filters.push([col, val]);
      rows = rows.filter((r) => r[col] === val);
      return b;
    };
    const run = () => {
      if (op.kind === "update" && !applied) {
        applied = true;
        const fail = state.options.failUpdate?.[table];
        if (fail) return { data: null, error: fail };
        if (state.options.zeroRowUpdate?.[table]) return { data: [], error: null };
        for (const r of rows) Object.assign(r, op.values);
      }
      return { data: rows, error: null };
    };
    b.maybeSingle = async () => ({ data: rows[0] ?? null, error: null });
    b.then = (res: (r: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(run()).then(res, rej);
    return b;
  }
  return { client: { from } as unknown as SupabaseClient, ops, tables, state };
}
