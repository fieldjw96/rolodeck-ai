import type { EventInput } from "../../db/event-input";
import type { IngestRejection } from "../../db/profile-input";
import type { AcceleratorClient } from "./accelerator-fetch";
import type { EventBatch } from "./json-ld-events";
import {
  matchHostsToProfiles,
  parseLumaEventHosts,
  type HostMatchProfile,
} from "./luma-event-hosts";

/**
 * The Cerebral Valley Source's run, without its environment: take the Events the list stated,
 * read the hosts of the ones on luma.com, and give each of those Events the attendees those
 * hosts matched. The same split `events-run.ts` and `team-pages-run.ts` make — everything worth
 * testing here, and fetch, print and an exit code in `scripts/ingest-events.ts`.
 *
 * Nothing in this file fetches: it is handed the one polite client (`accelerator-fetch.ts`,
 * which waits on `lib/ingest/throttle.ts` at one request a second per host and carries the
 * `User-Agent` naming this project) and calls it. That is what
 * `lib/ingest/boundaries.test.ts` asserts, and it is also what makes the condition in
 * docs/adr/0030 testable: the URLs this asks for are a value a test can read.
 */

/**
 * The one host whose Event pages are read, and the whole of the ADR's "no other host" condition.
 *
 * Exact rather than a suffix test: `luma.com` and nothing else. A suffix test would admit
 * `luma.com.example.net`, and an `endsWith(".luma.com")` would admit a subdomain nobody has
 * checked `robots.txt` for. Luma states its Event URLs as bare `luma.com/<slug>`, which is what
 * the capture holds; a list that started stating `www.luma.com` would lose Attendance for those
 * Events until someone widened this on purpose, which is the right way round.
 */
export const LUMA_EVENT_HOST = "luma.com";

/**
 * How many Event pages one run reads, per docs/adr/0030.
 *
 * The list holds about 20 Events covering roughly the next 30 hours, 15 of them on luma.com, so
 * twenty is "all of today's" with headroom rather than a sample. At one request a second it is
 * twenty seconds of a daily run, and it is a hard cap rather than a target: a list that
 * suddenly held two hundred Events would read twenty of them and say so, instead of spending
 * three minutes on Luma without anyone deciding to.
 */
export const CV_HOST_PAGES_PER_RUN = 20;

/**
 * Whether an Event's URL is a luma.com Event page, and so whether its hosts may be read.
 *
 * A URL that will not parse is not one: the Event is still written — `eventInputSchema` has
 * already accepted it as an `http(s)` URL — but nothing is requested for it.
 */
export function isLumaEventUrl(url: string): boolean {
  try {
    return new URL(url).host === LUMA_EVENT_HOST;
  } catch {
    return false;
  }
}

/**
 * The Event pages this run will request, in list order and capped. Exported so a test can read
 * the decision without a client: the ADR's condition is about which URLs are *chosen*, and
 * choosing them is separable from asking for them.
 */
export function lumaEventUrls(
  events: readonly EventInput[],
  limit: number = CV_HOST_PAGES_PER_RUN,
): string[] {
  // Distinct, so the cap counts pages rather than list entries. An Event's URL is also its
  // `externalId`, so two entries sharing one are one Event in the Diary anyway: asking Luma
  // for the same page twice would spend the cap on a row that is about to be overwritten.
  const urls = new Set(events.map((event) => event.url).filter(isLumaEventUrl));

  return [...urls].slice(0, limit);
}

/** What reading the Event pages added, and what it cost. */
export type CerebralValleyRun = EventBatch & {
  /** How many luma.com Event pages were fetched. */
  readonly hostPagesRead: number;
  /** How many Attendances the matched hosts state, across every Event. */
  readonly attendancesStated: number;
  /** How many hosts matched a Company Profile by name but not by website. */
  readonly hostWebsiteMismatch: number;
};

/**
 * Reads the hosts of each luma.com Event in the batch and gives that Event its attendees.
 *
 * An Event not on luma.com is passed through untouched, with no attendees and no request made
 * for it — the ADR's condition, and the reason it is written as a filter on the URL rather than
 * as a `try` around a fetch. An Event past the cap is passed through the same way.
 *
 * A page that cannot be fetched costs only itself: the Event is still written, and the failure
 * is a rejection naming its URL. One Event's page being down is not a reason to lose the other
 * nineteen, for the same reason `scripts/ingest-events.ts` does not let one Source stop the
 * others.
 *
 * `profiles` is read once by the caller and passed in, rather than queried per host: it is the
 * whole Catalogue's `(name, name_key, website host)`, which is a few hundred rows, and matching
 * twenty pages against it in memory is one query instead of fifty.
 */
export async function gatherCerebralValleyAttendance({
  batch,
  client,
  profiles,
  limit = CV_HOST_PAGES_PER_RUN,
}: {
  readonly batch: EventBatch;
  readonly client: AcceleratorClient;
  readonly profiles: readonly HostMatchProfile[];
  readonly limit?: number;
}): Promise<CerebralValleyRun> {
  const toRead = new Set(lumaEventUrls(batch.events, limit));

  const events: EventInput[] = [];
  const rejections: IngestRejection[] = [...batch.rejections];

  /** Attendees per URL already read, so a list that names one page twice asks for it once. */
  const alreadyRead = new Map<string, readonly string[]>();

  let hostPagesRead = 0;
  let attendancesStated = 0;
  let hostWebsiteMismatch = 0;

  for (const event of batch.events) {
    if (!toRead.has(event.url)) {
      events.push(event);
      continue;
    }

    const seen = alreadyRead.get(event.url);

    if (seen !== undefined) {
      events.push({ ...event, attendees: [...seen] });
      continue;
    }

    let html: string;
    try {
      html = (await client.get(event.url)).html;
    } catch (error: unknown) {
      rejections.push({
        field: "hosts",
        reason: `${event.url} could not be read for its hosts: ${
          error instanceof Error ? error.message : String(error)
        }`,
        raw: error,
      });
      // Recorded as "read, and it said nothing", so a page named twice is not asked for twice
      // and is not rejected twice either.
      alreadyRead.set(event.url, []);
      events.push(event);
      continue;
    }

    hostPagesRead += 1;

    const page = parseLumaEventHosts(html);
    rejections.push(...page.rejections);

    const matched = matchHostsToProfiles(page.hosts, profiles);
    hostWebsiteMismatch += matched.websiteMismatches;
    attendancesStated += matched.attendees.length;

    alreadyRead.set(event.url, matched.attendees);
    events.push({ ...event, attendees: [...matched.attendees] });
  }

  return {
    events,
    rejections,
    hostPagesRead,
    attendancesStated,
    hostWebsiteMismatch,
  };
}

/**
 * What reading the Event pages cost and found, in the lines the run prints under the Source's
 * own summary. Named as the Ticket names them, so a run's output can be grepped: a drop in
 * `host_pages_read` is Luma or the list changing shape, a drop in `attendances_stated` with
 * `host_pages_read` steady is the Catalogue rather than the Source, and
 * `host_website_mismatch` is how often a namesake nearly became an Attendance.
 */
export function describeCerebralValleyRun(run: CerebralValleyRun): string[] {
  return [
    `  host_pages_read=${run.hostPagesRead} ` +
      `attendances_stated=${run.attendancesStated} ` +
      `host_website_mismatch=${run.hostWebsiteMismatch}`,
  ];
}
