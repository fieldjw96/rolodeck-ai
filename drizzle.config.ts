import { defineConfig } from "drizzle-kit";

import { withBoundedTimeouts } from "./db/bounded-timeouts";

/**
 * `db:generate` needs no database; `db:migrate` needs DATABASE_URL, which CI points at a
 * scratch Postgres. The empty fallback keeps `drizzle-kit generate` usable without one.
 *
 * `withBoundedTimeouts` is Ticket #489: this is the only place this repo's own code touches the
 * connection string `drizzle-kit migrate` opens, so it is where that half of `db:migrate` gets
 * its `lock_timeout` and `statement_timeout` — see `db/bounded-timeouts.ts`.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./db/schema.ts",
  out: "./db/migrations",
  dbCredentials: { url: withBoundedTimeouts(process.env.DATABASE_URL ?? "") },
  // `anon`, `authenticated` and friends are created by Supabase, not by our migrations.
  entities: { roles: { provider: "supabase" } },
});
