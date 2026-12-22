import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { withBoundedTimeouts } from "../db/bounded-timeouts";
import {
  backfillPlainVisibleTextOnce,
  PLAIN_VISIBLE_TEXT_BACKFILL_V3,
  summariseBackfill,
} from "../db/plain-visible-text-backfill";
import {
  backfillEventTitleTrailingDateOnce,
  EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
  summariseEventTitleBackfill,
} from "../db/event-title-backfill";
import {
  backfillEventTitleVenuePlaceholderOnce,
  EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
  summariseEventTitleVenuePlaceholderBackfill,
} from "../db/event-title-venue-placeholder-backfill";
import {
  NEWS_MATCH_RESCORE_V1,
  NEWS_MATCH_RESCORE_V2,
  rescoreNewsItemsOnce,
  summariseNewsMatchRescore,
} from "../db/news-match-rescore";
import * as schema from "../db/schema";

/**
 * `db:migrate`'s own next step — see `package.json` — run immediately after `drizzle-kit
 * migrate` against the very same `DATABASE_URL`: `MIGRATION_DATABASE_URL` in `deploy.yml`'s
 * `migrate` step. That means this runs on every deploy, forever, not only the one after Ticket
 * #453 (or Ticket #469, which hardened the sanitiser and re-ran this under
 * `PLAIN_VISIBLE_TEXT_BACKFILL_V2`, or Ticket #481, which sanitised `profiles.name`,
 * `profiles.founders`, `job_postings.title` and `job_postings.location` for the first time and
 * re-ran this under `PLAIN_VISIBLE_TEXT_BACKFILL_V3`, or Ticket #534, which re-scores every
 * stored `news_items` row against `lib/news/match.ts`'s fixed matcher, or Ticket #547, which
 * re-runs that same rescore under a second marker for its own fix to the matcher — see
 * `db/news-match-rescore.ts`) merges, so it calls
 * `backfillPlainVisibleTextOnce` rather than `backfillPlainVisibleText` itself — see
 * `db/plain-visible-text-backfill.ts` for the
 * marker table that makes a deploy after the first one under a given marker a single cheap
 * lookup rather than a rescan of every Company Profile, News Article and News Item. The scratch
 * Postgres `ci.yml`'s `migrate` job stands up for free has no marker row yet, so it always
 * exercises the real backfill once.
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

  // Ticket #489: bounded so a row lock a concurrent write holds fails this connection loudly
  // instead of hanging it, the same as `drizzle-kit migrate`'s own connection gets from
  // `drizzle.config.ts`. See `db/bounded-timeouts.ts`.
  const client = postgres(withBoundedTimeouts(url), { prepare: false });

  try {
    const db = drizzle(client, { schema });
    // Ticket #489: one counts-only line per column as it finishes, rather than a single
    // summary a hang never reaches — never a live Catalogue row's own text, per CLAUDE.md.
    const reports = await backfillPlainVisibleTextOnce(
      db,
      PLAIN_VISIBLE_TEXT_BACKFILL_V3,
      (report) => console.log(summariseBackfill([report])),
    );
    if (reports === null) {
      console.log(
        `${PLAIN_VISIBLE_TEXT_BACKFILL_V3} backfill already ran; skipping.`,
      );
    }
    // Ticket #491: backfill event titles to strip trailing dates
    const titleReport = await backfillEventTitleTrailingDateOnce(
      db,
      EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
      (report) => console.log(summariseEventTitleBackfill(report)),
    );
    if (titleReport === null) {
      console.log(
        `${EVENT_TITLE_TRAILING_DATE_BACKFILL_V1} backfill already ran; skipping.`,
      );
    }
    // Ticket #494: backfill event titles to clean a Venue Placeholder prefix and a doubled
    // Members Only suffix
    const venuePlaceholderReport = await backfillEventTitleVenuePlaceholderOnce(
      db,
      EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
      (report) =>
        console.log(summariseEventTitleVenuePlaceholderBackfill(report)),
    );
    if (venuePlaceholderReport === null) {
      console.log(
        `${EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1} backfill already ran; skipping.`,
      );
    }
    // Ticket #534: re-score every stored `news_items` row against the matcher's fix for a
    // sentence- or list-initial capital, so a row already stored under the old rule — the
    // AgentJam Launch HN post attributed to Simplify among them — stops showing without
    // waiting for News to read that article again.
    const rescoreReport = await rescoreNewsItemsOnce(
      db,
      NEWS_MATCH_RESCORE_V1,
      (report) => console.log(summariseNewsMatchRescore(report)),
    );
    if (rescoreReport === null) {
      console.log(`${NEWS_MATCH_RESCORE_V1} backfill already ran; skipping.`);
    }
    // Ticket #547: re-score every stored `news_items` row again, against the matcher's fix for
    // a Company Profile whose own name carries no capital letter — "idler" among them — so a row
    // already stored under the old rule stops showing without waiting for News to read that
    // article again. `NEWS_MATCH_RESCORE_V1` has already run in production, so this re-runs the
    // same rescore under a second marker rather than skipping.
    const rescoreV2Report = await rescoreNewsItemsOnce(
      db,
      NEWS_MATCH_RESCORE_V2,
      (report) => console.log(summariseNewsMatchRescore(report)),
    );
    if (rescoreV2Report === null) {
      console.log(`${NEWS_MATCH_RESCORE_V2} backfill already ran; skipping.`);
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
