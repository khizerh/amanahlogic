/**
 * A tiny in-memory stand-in for the Supabase query builder, for the sponsorship tests.
 *
 * It is not a mock that returns canned answers: it holds rows per table and really
 * applies the filters the code under test asks for (eq / neq / is / ilike / limit),
 * so a missing organization filter or a wrong column shows up as a wrong result.
 *
 * Rows use the database's snake_case column names, exactly as PostgREST returns them.
 * Only the calls the sponsorship code makes are supported; anything else throws so a
 * new query cannot slip through untested.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export type Row = Record<string, unknown>;
export type DbError = { message: string; code?: string };

export interface FakeSupabaseOptions {
  /** Make every query on this table fail with this error. */
  errors?: Record<string, DbError>;
}

export interface QueryLog {
  table: string;
  calls: Array<[method: string, args: unknown[]]>;
}

/** Postgres LIKE/ILIKE pattern to RegExp: % is any run of characters, _ is any one character. */
export function likeToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`, "i");
}

export function fakeSupabase(tables: Record<string, Row[]>, options: FakeSupabaseOptions = {}) {
  const queries: QueryLog[] = [];

  function from(table: string) {
    if (!(table in tables)) throw new Error(`fakeSupabase: unexpected table "${table}"`);
    const log: QueryLog = { table, calls: [] };
    queries.push(log);

    let rows = [...tables[table]];
    const record = (method: string, args: unknown[]) => log.calls.push([method, args]);
    const error = options.errors?.[table] ?? null;

    const builder: Record<string, unknown> = {};
    const chain = (method: string, apply: (args: unknown[]) => void) => {
      builder[method] = (...args: unknown[]) => {
        record(method, args);
        apply(args);
        return builder;
      };
    };

    chain("select", () => {});
    chain("order", () => {});
    chain("eq", ([col, val]) => {
      rows = rows.filter((r) => r[col as string] === val);
    });
    chain("neq", ([col, val]) => {
      rows = rows.filter((r) => r[col as string] !== val);
    });
    chain("is", ([col, val]) => {
      rows = rows.filter((r) => (val === null ? r[col as string] == null : r[col as string] === val));
    });
    chain("ilike", ([col, pattern]) => {
      const re = likeToRegExp(String(pattern));
      rows = rows.filter((r) => re.test(String(r[col as string] ?? "")));
    });
    chain("limit", ([n]) => {
      rows = rows.slice(0, Number(n));
    });

    builder.maybeSingle = async () => {
      record("maybeSingle", []);
      return error ? { data: null, error } : { data: rows[0] ?? null, error: null };
    };
    builder.single = async () => {
      record("single", []);
      if (error) return { data: null, error };
      return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: "no rows" } };
    };
    builder.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(error ? { data: null, error } : { data: rows, error: null }).then(resolve, reject);

    return builder;
  }

  const client = { from } as unknown as SupabaseClient;
  return { client, queries, tables };
}
