import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import {
  backfillPlainVisibleText,
  summariseBackfill,
} from "../db/plain-visible-text-backfill";
import * as schema from "../db/schema";

/**
 * `db:migrate`'s own next step — see `package.json` — run immediately after `drizzle-kit
 * migrate` against the very same `DATABASE_URL`: `MIGRATION_DATABASE_URL` in `deploy.yml`'s
 * `migrate` step, so this is still the one write that step makes to production, and the scratch
 * Postgres `ci.yml`'s `migrate` job already stands up, where an empty database makes every
 * count this prints zero.
 *
 * Connects directly with `postgres`, the same driver `drizzle-kit` itself uses, rather than
 * through `db/connection.ts`'s `getDb()`: that connection refuses to log in as anything but
 * `rolodeck_app`, which cannot run this — the role deliberately holds no privilege outside
 * `asUser()`, and in any case the DDL `drizzle-kit migrate` just ran needs a role this one
 * is not. See `db/plain-visible-text-backfill.ts` for why this is a script and not a numbered
 * `.sql` migration, and CLAUDE.md and docs/adr/0014 for why `DATABASE_URL` is the privileged
 * connection for the length of a migrate step and nowhere else.
 */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;

  if (url === undefined || url === "") {
    throw new Error(
      "DATABASE_URL is not set. This runs as db:migrate's own next step, over the same " +
        "connection drizzle-kit migrate just used; it is not meant to be run on its own.",
    );
  }

  const client = postgres(url, { prepare: false });

  try {
    const db = drizzle(client, { schema });
    const reports = await backfillPlainVisibleText(db);
    console.log(summariseBackfill(reports));
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
