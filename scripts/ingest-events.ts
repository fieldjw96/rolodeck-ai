import type { Database } from "../db/connection";
import { persistEvents, readHostMatchProfiles } from "../db/events";
import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import type { IngestRejection } from "../db/profile-input";
import {
  createAcceleratorClient,
  type AcceleratorClient,
} from "../lib/ingest/accelerator-fetch";
import {
  CEREBRAL_VALLEY_SF_URL,
  CEREBRAL_VALLEY_SOURCE,
  parseCerebralValleyEvents,
} from "../lib/ingest/cerebral-valley";
import {
  describeCerebralValleyRun,
  gatherCerebralValleyAttendance,
} from "../lib/ingest/cerebral-valley-run";
import { describeFailure } from "../lib/ingest/driver-error";
import {
  describeFailedSources,
  failedSourceRejection,
  noEventsRejection,
  summariseEventSource,
} from "../lib/ingest/events-run";
import type { EventBatch } from "../lib/ingest/json-ld-events";
import { LUMA_CALENDARS, parseLumaCalendar } from "../lib/ingest/luma-calendar";
import {
  describeEmptySources,
  emptySources,
  type SourceRun,
} from "../lib/ingest/multi-source-run";
import {
  parseTechmemeEvents,
  TECHMEME_EVENTS_SOURCE,
  TECHMEME_EVENTS_URL,
} from "../lib/ingest/techmeme-events";

/**
 * The operator entry point for the Diary's events Sources: Techmeme's conference feed, the
 * named Luma calendars in `LUMA_CALENDARS`, and Cerebral Valley's curated San Francisco list.
 * Everything worth testing lives in `lib/ingest/` and `db/events.ts`; this file is fetch,
 * parse, persist, and an exit code — the same split `scripts/ingest-accelerator-batches.ts`
 * makes.
 *
 * On demand only. It is not in `npm test` and not in CI: it makes real requests to live sites
 * and writes real rows as the ingest role.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run ingest:events
 *
 * Requests go through `createAcceleratorClient`, which is this repo's one polite outbound
 * client rather than anything accelerator-specific: every request waits on
 * `lib/ingest/throttle.ts` at one a second per host, and carries the `User-Agent` naming this
 * project that the accelerator Sources send. Every Luma calendar is the same host, so reading
 * four of them is four requests a second apart rather than four at once. No site below requires
 * a `User-Agent`.
 *
 * `robots.txt`, checked with `curl` on 2026-09-13 before either original fixture was captured:
 *
 * - Techmeme (`www.techmeme.com/robots.txt`): `User-agent: *` disallows `/r2/`, `/r/`,
 *   `/goto/`, `/gotos/`, `/igoto/`, `/igotos/`, `/do/`, `/search/`, `/timeline/`, `/track/` and
 *   `/*.jpg`. `/events.ics` is none of them. Each Event's `URL` is a `/r2/` redirect, which this
 *   script never requests: it is stored as the link a person follows from the Diary.
 * - Luma (`luma.com/robots.txt`): the only group is `User-agent: Googlebot`, disallowing
 *   `/social-share`, `/in/`, `/company/` and `/session-*`. There is no `User-agent: *` group,
 *   so nothing is disallowed to this client, and `/genai-sf` would be allowed even under
 *   Googlebot's rules. Re-checked unchanged on 2026-09-17 for the three calendars added then;
 *   `lib/ingest/luma-calendar.ts` records that check beside the calendars it covers. Re-checked
 *   again on 2026-11-30, still unchanged, for the luma.com Event pages Cerebral Valley's Source
 *   reads; `lib/ingest/luma-event-hosts.ts` records that one.
 * - Cerebral Valley (`cerebralvalley.ai/robots.txt`), checked with `curl` on 2026-11-30: the
 *   `User-agent: *` group allows `/` and disallows `/auth/`, `/api/`, `/profile/create`,
 *   `/events/~/`, `/showcase/~/`, `/*.json$` and a list of URLs carrying particular query
 *   parameters. `/events/san-francisco` is none of them. `cerebralvalley.ai/terms` is a 404, so
 *   there are no terms of use beyond that file. `lib/ingest/cerebral-valley.ts` records this
 *   beside the parser.
 *
 * Considered and dropped: Berkeley SkyDeck's Demo Day pages, which state exactly which
 * companies present — real attendance — but never state the date of the Demo Day itself, so
 * there is no `start_date` to give an Event. Which Luma calendars are read, why each one, and
 * the rule for adding another are in `lib/ingest/luma-calendar.ts` rather than here.
 *
 * Attendance only links to Company Profiles already in the Deck, so run the Profile Sources
 * first. An Event whose hosts match nothing is still written; its attendances fill in the next
 * time this runs after those companies arrive.
 *
 * One Source failing does not stop the others: a calendar that cannot be fetched, or whose
 * JSON-LD has changed shape, is a rejection naming it and the loop carries on. Exits non-zero
 * when any Source wrote no Events, even if the others wrote rows: a feed whose shape has drifted
 * returns nothing and reports success, and summing every Source's counts before checking would
 * let a healthy Techmeme hide four dead calendars. See `lib/ingest/multi-source-run.ts`.
 */

/**
 * What one Source does to produce its Events, and the lines only it can say about having done
 * so. Every Source so far is one request and a parse; Cerebral Valley is that plus a bounded
 * read of each luma.com Event's own page, which is why `gather` takes the client rather than
 * the script fetching `url` on its behalf. `url` is still named here because the "parsed
 * cleanly but listed nothing" rejection quotes it.
 */
type Gathered = EventBatch & { readonly notes?: readonly string[] };

type Source = {
  readonly source: string;
  readonly url: string;
  readonly gather: (
    client: AcceleratorClient,
    db: Database,
  ) => Promise<Gathered>;
};

/** One request, one parse: every Source but Cerebral Valley. */
function onePage(
  source: string,
  url: string,
  parse: (text: string) => EventBatch,
): Source {
  return {
    source,
    url,
    gather: async (client) => parse((await client.get(url)).html),
  };
}

/**
 * Cerebral Valley: one request to the list page, then at most `CV_HOST_PAGES_PER_RUN` requests
 * to the luma.com Event pages the list named, and no request to any other host. See
 * docs/adr/0030 for the conditions and `lib/ingest/cerebral-valley-run.ts` for the choosing of
 * those URLs, which is where a test can read it.
 *
 * The Catalogue's Company Profiles are read once, here, rather than per host: matching twenty
 * pages' hosts against a few hundred rows in memory is one query instead of fifty.
 */
async function gatherCerebralValley(
  client: AcceleratorClient,
  db: Database,
): Promise<Gathered> {
  const page = await client.get(CEREBRAL_VALLEY_SF_URL);
  const batch = parseCerebralValleyEvents(page.html);

  const run = await gatherCerebralValleyAttendance({
    batch,
    client,
    profiles: await readHostMatchProfiles(db),
  });

  return { ...run, notes: describeCerebralValleyRun(run) };
}

const SOURCES: readonly Source[] = [
  onePage(TECHMEME_EVENTS_SOURCE, TECHMEME_EVENTS_URL, parseTechmemeEvents),
  ...LUMA_CALENDARS.map(({ source, url }) =>
    onePage(source, url, parseLumaCalendar),
  ),
  {
    source: CEREBRAL_VALLEY_SOURCE,
    url: CEREBRAL_VALLEY_SF_URL,
    gather: gatherCerebralValley,
  },
];

async function main(): Promise<void> {
  const client = createAcceleratorClient();
  const db = await getIngestDb();

  const runs: SourceRun[] = [];
  const failures: IngestRejection[] = [];

  for (const { source, url, gather } of SOURCES) {
    try {
      const parsed = await gather(client, db);

      const rejections =
        parsed.events.length === 0
          ? [...parsed.rejections, noEventsRejection(source, url)]
          : parsed.rejections;

      const report = await persistEvents(db, { source, events: parsed.events });

      console.log(
        summariseEventSource({
          source,
          events: parsed.events,
          rejections,
          report,
          notes: parsed.notes,
        }),
      );
      runs.push({ source, report });
    } catch (error: unknown) {
      const rejection = failedSourceRejection(source, error);
      console.error(rejection.reason);
      failures.push(rejection);
    }
  }

  const empty = emptySources(runs);
  const problems = [
    ...(empty.length > 0 ? [describeEmptySources(empty, "Events")] : []),
    ...(failures.length > 0 ? [describeFailedSources(failures)] : []),
  ];

  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }
}

main()
  .catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
