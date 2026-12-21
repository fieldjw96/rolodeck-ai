import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import { describeFailure } from "../lib/ingest/driver-error";
import { createHnHiringClient } from "../lib/ingest/hn-hiring-fetch";
import {
  readHnHiring,
  summariseHnHiringRun,
} from "../lib/ingest/hn-hiring-run";

/**
 * The operator entry point for the monthly Hacker News "Who is hiring?" Source. Everything worth
 * testing lives in `lib/ingest/hn-hiring*.ts` and `db/hn-hiring.ts`; this file is environment in,
 * stdout out, and an exit code. See docs/adr/0037 and docs/ingest.md's "Open roles".
 *
 * **Two requests to `hn.algolia.com` a run**: one `search_by_date` to find the latest thread, one
 * `items/<id>` to read it. The API is public and takes no key, and `hn.algolia.com/robots.txt`
 * returns 404, which RFC 9309 2.3.1.3 reads as allowing everything — checked by hand on
 * 2026-12-18, and already relied on by News's search of Hacker News history (docs/adr/0018) and
 * by Launch HN (docs/adr/0023).
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run ingest:hn-hiring
 *
 * One credential and no other environment. Open roles are Catalogue, so there is no User for it
 * to be told about.
 *
 * Exits non-zero when the search lists no "Who is hiring?" thread, when the thread's response has
 * changed shape, or when the thread yields no postings at all. It does *not* fail on a run that
 * attached nothing: most of the thread is companies the Catalogue does not hold, and no overlap
 * in a given month is a true answer rather than a broken parser.
 */
async function main(): Promise<void> {
  const report = await readHnHiring(await getIngestDb(), {
    client: createHnHiringClient(),
  });

  console.log(summariseHnHiringRun(report));
}

main()
  .catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
