/**
 * Why a Company Profile is Archived, as a closed list. Two reasons and no more:
 *
 * - `retired-source`: every Source that found this company is a Retired Source, so nothing in
 *   the app would ever have dealt it again. Set once, by migration `0023_archive_companies`,
 *   over the rows already in the Catalogue when Jack approved the cleanup on 1 Dec 2026.
 * - `source-stated-exit`: a live Source's own page states the company has exited — acquired,
 *   public, inactive. Set by ingest, the next time that Source is read, for a company whose
 *   Company Profile already exists; a brand-new one is still only a rejection and is never
 *   inserted at all. See Ticket #387 and Ticket #389.
 *
 * Nothing infers a reason. Stage `growth` is not an exit flag, a missing website is not an exit,
 * and a company that has simply vanished from its Source's page is left alone. See
 * docs/adr/0031.
 *
 * Its own module, and not `db/archived.ts` beside the predicate, for the reason
 * `db/opening-input.ts` is its own module: `db/schema.ts` builds the check constraint from this
 * list, and a vocabulary the schema reads may not import the schema back. `db/archived.ts`
 * re-exports it, so nothing outside these two files needs to know which half it lives in.
 */
export const ARCHIVED_REASONS = [
  "retired-source",
  "source-stated-exit",
] as const;

export type ArchivedReason = (typeof ARCHIVED_REASONS)[number];
