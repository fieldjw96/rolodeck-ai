import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import { createAcceleratorClient } from "../lib/ingest/accelerator-fetch";
import { describeFailure } from "../lib/ingest/driver-error";
import {
  runSpeedrunIngest,
  speedrunRunFailure,
  summariseSpeedrunRun,
} from "../lib/ingest/speedrun-run";

/**
 * The operator entry point for the a16z speedrun Source. Everything worth testing lives in
 * `lib/ingest/`; this file is argv in, stdout out, and an exit code — the same split
 * `scripts/ingest-accelerator-batches.ts` and `scripts/ingest-ycombinator.ts` make.
 *
 * On demand only. It is not in `npm test` and not in CI: it makes real requests to a live site
 * and writes real rows as the ingest role.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run ingest:speedrun
 *
 * `speedrun.a16z.com/robots.txt` answered 404 when checked on 2026-11-30 — RFC 9309 2.3.1.3
 * reads an absent `robots.txt` as allowing everything, the same reading `job-board-fetch.ts`'s
 * own header gives Ashby's 401. Nothing here needs to be more careful than that reading asks:
 * one request a second, through `lib/ingest/accelerator-fetch.ts`, to `speedrun.a16z.com` alone.
 *
 * `https://speedrun.a16z.com/terms-of-use` has no clause about automated access or scraping. It
 * does say the site's content "should not be used, modified, or reproduced without prior written
 * consent." Jack decided, on 2026-11-30, to go ahead on the basis that Rolodeck stores facts —
 * names, websites, locations, Founders and their public links, a one-line description — rather
 * than reproducing the site, and links every Company Profile back to its own speedrun page (see
 * `links.sourcePage` in `lib/ingest/speedrun.ts`). No ADR records this: if a16z objects, this
 * Source is frozen the way ADR 0027 describes for YC's own Terms.
 *
 * Exits non-zero when the companies list parses to zero slugs, or when every company page this
 * run fetched failed.
 */
async function main(): Promise<void> {
  const capturedAt = new Date().toISOString().slice(0, 10);

  const run = await runSpeedrunIngest(
    createAcceleratorClient(),
    await getIngestDb(),
    capturedAt,
  );

  console.log(summariseSpeedrunRun(run));

  const failure = speedrunRunFailure(run);

  if (failure !== undefined) {
    throw new Error(failure);
  }
}

main()
  .catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
