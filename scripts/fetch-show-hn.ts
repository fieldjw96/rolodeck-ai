import { persistProfiles, type ProfileCandidate } from "../db/ingest";
import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import { describeFailure } from "../lib/ingest/driver-error";
import { wroteNothing } from "../lib/ingest/form-d-run";
import {
  parseShowHnPosts,
  showHnSearchResponseSchema,
  SHOW_HN_SOURCE,
  toProfileProvenance,
  type Capture,
} from "../lib/ingest/show-hn";
import { describeSectorFallthrough } from "../lib/ingest/sector";

/**
 * Reads today's Show HN posts from Algolia's Hacker News Search API and writes what parses as
 * a company to `profiles`. Live, network-touching, and deliberately not part of `npm test` or
 * CI: `lib/ingest/show-hn.test.ts` covers the parsing offline, against committed fixtures, and
 * this is the one place that actually calls the API and the database.
 *
 * **`show-hn` is a Retired Source (docs/adr/0025).** Nothing runs this on a schedule any more:
 * its workflow is deleted, and a hand run writes Company Profiles the Deck will not deal, News
 * will not gather for and the team-page enrichment will not read a site for. The rows already
 * written stay in the Catalogue, and on any Watchlist that Kept them. Running it by hand is
 * still how the parser is exercised against the live API.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run source:show-hn
 *
 * Exits non-zero when the run wrote no Profiles at all, by the same inserted-plus-updated rule
 * every other Source fails on (`wroteNothing`, `lib/ingest/form-d-run.ts`): a source that has
 * changed shape writes nothing and reports success, and a week whose companies were all seen
 * before is a healthy re-run, not a failure — see `docs/adr/0008` on why `inserted === 0` alone
 * would cry wolf on that second case.
 */

const ALGOLIA_URL =
  "https://hn.algolia.com/api/v1/search_by_date?tags=show_hn&hitsPerPage=500";

async function fetchShowHnPosts(): Promise<{
  hits: unknown[];
  capture: Capture;
}> {
  const response = await fetch(ALGOLIA_URL);

  if (!response.ok) {
    throw new Error(
      `Algolia returned ${response.status} ${response.statusText}`,
    );
  }

  const body = showHnSearchResponseSchema.parse(await response.json());

  return {
    hits: body.hits,
    capture: {
      query: ALGOLIA_URL,
      // A day, not a timestamp: the same grain the fixtures' `.meta.json` siblings record.
      capturedAt: new Date().toISOString().slice(0, 10),
    },
  };
}

async function main(): Promise<void> {
  const { hits, capture } = await fetchShowHnPosts();
  const batch = parseShowHnPosts(hits, capture);

  const candidates: ProfileCandidate[] = batch.profiles.map((profile) => ({
    input: profile.input,
    provenance: toProfileProvenance(profile.attribution),
  }));

  const report = await persistProfiles(await getIngestDb(), {
    source: SHOW_HN_SOURCE,
    candidates,
  });

  console.log(
    `show-hn: read ${hits.length} post(s), skipped ${batch.rejections.length} not a company or with no confident sector, ` +
      `inserted ${report.inserted}, updated ${report.updated}, rejected ${report.rejected} at the write path.`,
  );

  for (const line of describeSectorFallthrough(batch.fallthrough)) {
    console.log(line);
  }

  for (const rejection of batch.rejections) {
    console.log(`  skipped (${rejection.field}): ${rejection.reason}`);
  }

  for (const rejection of report.rejections) {
    console.log(`  rejected (${rejection.field}): ${rejection.reason}`);
  }

  if (wroteNothing(report)) {
    throw new Error(
      "show-hn wrote no Profiles. Either Show HN has nothing new today, or this source has " +
        "changed shape.",
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
