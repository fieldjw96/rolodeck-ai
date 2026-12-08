/**
 * Ticket #489: the migrate step hung for 35 minutes, most likely waiting on a row lock a
 * concurrent write held, because nothing bounded how long either half of `db:migrate` —
 * `drizzle-kit migrate` or `scripts/backfill-plain-visible-text.ts` — would wait. `lock_timeout`
 * bounds how long a statement may wait to *acquire* a lock before Postgres gives up with its
 * own error; `statement_timeout` then bounds how long the statement may run once it has one.
 * Both are ordinary, non-superuser-settable GUCs.
 */
export const MIGRATION_LOCK_TIMEOUT = "10s";
export const MIGRATION_STATEMENT_TIMEOUT = "3min";

/**
 * Adds `lock_timeout` and `statement_timeout` to a Postgres connection URL as startup
 * parameters. postgres-js — the driver both `drizzle-kit migrate` and
 * `scripts/backfill-plain-visible-text.ts` connect with — forwards any query parameter it does
 * not itself recognise into the connection's startup message, which Postgres applies the same
 * as `SET` at login. That is the only lever available for `drizzle-kit migrate`'s own
 * connection, which this repo's code never constructs directly.
 *
 * `db/plain-visible-text-backfill.ts`'s own transactions set the same two values again with
 * `SET LOCAL`, in case whatever sits in front of Postgres — Supabase's session pooler, in
 * production — does not forward an unrecognised startup parameter; this function is still used
 * for that connection too, so the bound already holds even before a transaction opens.
 *
 * A no-op on an empty string, since `drizzle.config.ts` loads this for `db:generate` too, which
 * needs no `DATABASE_URL` at all.
 */
export function withBoundedTimeouts(url: string): string {
  if (url === "") return url;

  const parsed = new URL(url);
  parsed.searchParams.set("lock_timeout", MIGRATION_LOCK_TIMEOUT);
  parsed.searchParams.set("statement_timeout", MIGRATION_STATEMENT_TIMEOUT);
  return parsed.toString();
}
