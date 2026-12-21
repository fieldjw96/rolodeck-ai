import type { Database } from "../../db/connection";
import {
  readHiringMatchProfiles,
  recordHnHiringPostings,
  type MatchedPosting,
} from "../../db/hn-hiring";
import {
  latestWhoIsHiringThread,
  parseWhoIsHiringThread,
  threadItemsUrl,
  WHO_IS_HIRING_SEARCH_URL,
  type HnHiringRejection,
  type WhoIsHiringThread,
} from "./hn-hiring";
import type { HnHiringClient } from "./hn-hiring-fetch";
import { matchPostingsToProfiles } from "./hn-hiring-match";

/**
 * The monthly Hacker News "Who is hiring?" Source, end to end: find the latest thread, read it,
 * match each posting to a Company Profile the Catalogue already holds, and store the matches as
 * Open roles. See docs/adr/0037, which amends docs/adr/0029.
 *
 * Two requests to `hn.algolia.com` a run and no more, through the one client allowed to make
 * them (`hn-hiring-fetch.ts`), which is injected here rather than built, so this whole module is
 * tested offline against the captures in `db/fixtures/hn-who-is-hiring-*.json`.
 */

export type HnHiringReport = {
  readonly thread: WhoIsHiringThread;
  /** Top-level comments read as a posting. */
  readonly postingsRead: number;
  /** Postings attached to a Company Profile, and so stored. */
  readonly postingsAttached: number;
  /** Attached by a link's host rather than by the name — docs/adr/0028's strong rule. */
  readonly attachedByWebsite: number;
  readonly websiteMismatches: number;
  /** Postings that are no Company Profile in the Catalogue. Most of the thread, by design. */
  readonly postingsUnmatched: number;
  readonly postingsOpen: number;
  readonly postingsClosed: number;
  readonly internshipsOpen: number;
  readonly rejections: readonly HnHiringRejection[];
};

export type HnHiringRunOptions = {
  /** See `createHnHiringClient`. */
  readonly client: HnHiringClient;
  readonly now?: Date;
};

/**
 * One run.
 *
 * Throws, rather than reporting, in the three cases the Ticket calls a failed run: a search
 * response with no "Who is hiring?" thread in it, a thread response whose own shape has changed,
 * and a thread with no postings at all. This Source has exactly one input and reads it once a
 * month — there is no second feed for a quiet month to hide behind — so each of those is the
 * Source having changed shape, which per CLAUDE.md fails loudly at the edge naming what moved.
 */
export async function readHnHiring(
  db: Database,
  { client, now = new Date() }: HnHiringRunOptions,
): Promise<HnHiringReport> {
  const chosen = latestWhoIsHiringThread(
    await client.get(WHO_IS_HIRING_SEARCH_URL),
  );

  if (!chosen.success) {
    throw new Error(
      `${WHO_IS_HIRING_SEARCH_URL} answered a shape this cannot read ` +
        `(${chosen.rejection.field}): ${chosen.rejection.reason}`,
    );
  }

  const { thread } = chosen;
  const itemsUrl = threadItemsUrl(thread.id);
  const parsed = parseWhoIsHiringThread(await client.get(itemsUrl));

  if (!parsed.success) {
    throw new Error(
      `${itemsUrl} answered a shape this cannot read ` +
        `(${parsed.rejection.field}): ${parsed.rejection.reason}`,
    );
  }

  if (parsed.postings.length === 0) {
    throw new Error(
      `${itemsUrl} — "${thread.title}" — yielded no postings at all, from ` +
        `${parsed.rejections.length} comment(s) this could not read. Either the thread has just ` +
        "been posted, or the way a posting is written has changed.",
    );
  }

  const matches = matchPostingsToProfiles(
    parsed.postings,
    await readHiringMatchProfiles(db),
  );

  const matched: MatchedPosting[] = matches.matched.map((match) => ({
    profileId: match.profileId,
    posting: match.posting.input,
  }));

  const written = await recordHnHiringPostings(db, {
    postings: matched,
    at: now,
  });

  return {
    thread,
    postingsRead: parsed.postings.length,
    postingsAttached: matches.matched.length,
    attachedByWebsite: matches.matched.filter((match) => match.on === "website")
      .length,
    websiteMismatches: matches.websiteMismatches,
    postingsUnmatched: matches.unmatched,
    postingsOpen: written.open,
    postingsClosed: written.closed,
    internshipsOpen: written.internships,
    rejections: parsed.rejections,
  };
}

/**
 * A run that read the thread and attached nothing to anybody is still a success.
 *
 * Most of the thread is companies the Catalogue does not hold — the Ticket measured 15% of
 * November 2026's postings as Y Combinator companies — so a month that overlaps it in no company
 * at all is a true answer about that overlap, not a parser that has rotted. The cases that *are*
 * a rotted parser are a search response with no thread in it, a thread response whose shape has
 * changed, and a thread that yields no postings; `readHnHiring` throws on all three, which is
 * what the run exits non-zero on. There is nothing left for an exit-code rule to decide, which
 * is why this Source has no `wroteNothing` of its own.
 */
export function summariseHnHiringRun(report: HnHiringReport): string {
  return [
    `Hacker News "Who is hiring?": ${report.thread.title} (${report.thread.id}).`,
    `  postings_read: ${report.postingsRead}`,
    `  postings_attached: ${report.postingsAttached}`,
    `  attached_by_website: ${report.attachedByWebsite}`,
    `  website_mismatches: ${report.websiteMismatches}`,
    `  postings_matching_nothing: ${report.postingsUnmatched}`,
    `  postings_open: ${report.postingsOpen}`,
    `  postings_closed: ${report.postingsClosed}`,
    `  internships_open: ${report.internshipsOpen}`,
    `  rejections: ${report.rejections.length}`,
    ...report.rejections.map(
      (rejection) =>
        `  rejected comment ${rejection.commentId} (${rejection.field}): ${rejection.reason}`,
    ),
  ].join("\n");
}
