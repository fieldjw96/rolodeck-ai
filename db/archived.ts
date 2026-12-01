import { isNull, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { nameKeyOfText } from "../lib/ingest/luma-event-hosts";
import { ARCHIVED_REASONS, type ArchivedReason } from "./archived-reasons";
import { profiles } from "./schema";

/**
 * Archiving a company, in one module, the way `db/retired-sources.ts` holds the whole of
 * retiring a Source: the vocabulary, the one predicate every read path uses, and the two
 * helpers the write paths need. See docs/adr/0031 and CONTEXT.md for the term.
 *
 * An **Archived** Company Profile is hidden from every signed-in read and is not deleted. The
 * row stays, and so does everything pointing at it: a User's Keeps and Passes, the News
 * Attributions already stored, and the Attendances a Source stated. That is the whole of
 * phase 1 — the hard delete is a later Ticket, which this ADR permits and does not perform.
 */

export { ARCHIVED_REASONS, type ArchivedReason };

/**
 * The row is not Archived: a Company Profile the app may still show. Add it to a `where` and
 * the query stops answering with Archived rows.
 *
 * `archived_at` is the only column it reads. The *reason* is for the coverage report and for an
 * operator reading the table; no read path branches on it, because hidden is the same hidden
 * whichever decision put it there.
 *
 * One predicate covers both halves of docs/adr/0031's rule. Hiding every Archived row hides a
 * Company whose every Sibling is archived for free — there is no row of it left to answer with
 * — while a Company that still has a live Sibling keeps its record, because that Sibling is not
 * archived and this does not touch it. Where a query is keyed by a *Keep* rather than by a row,
 * the Watchlist and the News page re-point that Keep at a Sibling this predicate admits; see
 * `readKeptProfiles` in `db/deck.ts`.
 *
 * In the Deck and in the coverage report's persona Deck it belongs **before** the `sibling_rank`
 * window, for the reason `fromLiveSource` does (docs/adr/0024, docs/adr/0025): a company whose
 * Archived Sibling would have won the window has to be dealt under its live Sibling rather than
 * disappear with it.
 *
 * `rowNotArchived` is the same clause about a named row rather than the current one, for a query
 * that reads `profiles` twice: the Diary asks it of the *attending* Sibling while the swiped one
 * stays `profiles`, so that one predicate still states the rule once.
 */
export const rowNotArchived = (table: { archivedAt: AnyPgColumn }) =>
  isNull(table.archivedAt);
export const notArchived = rowNotArchived(profiles);

/**
 * The `name_key`s of names a Source stated, deduplicated — what a company already in the
 * Catalogue is found by, since `(source, name_key)` is the Catalogue's own write key
 * (docs/adr/0008).
 *
 * `nameKeyOfText` is the TypeScript twin of the generated `profiles.name_key` column, used here
 * for the reason `persistEvents` uses it: the other half of the comparison is a name read off a
 * page, and two normalisations is two chances to disagree.
 */
export const nameKeysOf = (names: Iterable<string>): string[] => [
  ...new Set([...names].map((name) => nameKeyOfText(name))),
];

/**
 * `archived_at` and `archived_reason` as one `set`, so the two columns are never written apart
 * — which the check constraint would refuse anyway, and this is why it never has to.
 *
 * `now()` rather than a JavaScript `Date`: the marker records when the database archived the
 * row, the same clock migration `0023_archive_companies` stamps its own backfill with.
 */
export const archivedNow = (reason: ArchivedReason) => ({
  archivedAt: sql`now()`,
  archivedReason: reason,
});
