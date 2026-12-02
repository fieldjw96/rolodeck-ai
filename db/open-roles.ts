import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { notArchived, rowNotArchived } from "./archived";
import type { Database } from "./connection";
import { sameCompany } from "./deck";
import type { EmploymentType } from "./opening-input";
import { jobBoards, jobPostings, profiles } from "./schema";

/**
 * Open roles, read for the UI: one Company Profile's own postings, with its Siblings', and the
 * counts the Deck and Watchlist badge from. See docs/adr/0029 for the tables this reads and
 * CONTEXT.md for "Open role". The write side is `db/openings.ts`; this is the read side,
 * `db/events.ts`'s `readEventsForProfile` is to `persistEvents`.
 */

/** One Open role, as the Roles tab shows it. */
export type OpenRole = {
  readonly title: string;
  readonly location: string | null;
  readonly employmentType: EmploymentType;
  readonly isInternship: boolean;
  readonly url: string;
  readonly postedAt: Date | null;
};

/** A Sibling of the requested Company Profile, for both queries below. One alias, reused: the
 * two queries never run inside the same statement, so there is nothing for it to collide with. */
const sibling = alias(profiles, "role_sibling");

/**
 * The open postings (`closed_at is null`) for one Company Profile and its Siblings, newest
 * `posted_at` first and nulls last — a board that states no date is not the oldest posting, it
 * is one whose date is unknown, so it belongs at the end rather than at the start.
 *
 * Siblings are read through `sameCompany`/`companyPartition` (`db/deck.ts`), the collapse the
 * Deck and the Watchlist already read every other surface through, rather than `name_key`: a
 * row with no `company_id` is a company of one and is not pulled in with every other unassigned
 * row. A posting may sit on a Sibling's own `profile_id` rather than the requested Profile's —
 * the `(provider, external_id)` index is global, and a posting belongs to whichever Sibling
 * checked its board last (docs/adr/0029) — so reading only `profileId`'s own rows would miss it.
 *
 * `profiles` is joined in, filtered to the one requested row, rather than resolved to a company
 * key first: `sameCompany` is written against the literal `profiles` table, and joining it in is
 * what lets this reuse that expression rather than re-deriving it. An id that is not a Company
 * Profile's matches no row here, so this answers `[]` for one exactly as it does for a Profile
 * with no open postings; the route tells the two apart itself.
 *
 * Archived twice over, because this reads `profiles` twice and the rule is about both rows.
 * `notArchived` is the requested row: an Archived Company Profile is hidden from the app, so it
 * answers with no roles, the way `readEventsForProfile` answers with no Events. `rowNotArchived`
 * is the Sibling whose board the posting sits on, by the argument `readNews` makes for an
 * Attribution — an Archived row's data is hidden with it, even where a live Sibling still shows
 * the company. Nothing is deleted: the `job_postings` rows stay exactly as the board stated
 * them. This costs a live company no roles it should show, because `readBoardCandidates`
 * (`db/openings.ts`) has never sought a board for a Retired Source's row and now seeks none for
 * an Archived one either, so no posting of a live company is owned by a row this hides. See
 * docs/adr/0031 and docs/adr/0029.
 */
export async function readOpenRoles(
  db: Database,
  profileId: string,
): Promise<OpenRole[]> {
  return db
    .select({
      title: jobPostings.title,
      location: jobPostings.location,
      employmentType: jobPostings.employmentType,
      isInternship: jobPostings.isInternship,
      url: jobPostings.url,
      postedAt: jobPostings.postedAt,
    })
    .from(profiles)
    .innerJoin(sibling, sameCompany(sibling))
    .innerJoin(jobPostings, eq(jobPostings.profileId, sibling.id))
    .where(
      and(
        eq(profiles.id, profileId),
        notArchived,
        rowNotArchived(sibling),
        isNull(jobPostings.closedAt),
      ),
    )
    .orderBy(
      sql`${jobPostings.postedAt} desc nulls last`,
      sql`${jobPostings.id} asc`,
    );
}

/**
 * Whether the Company Profile `profileId` names, or any Sibling of it, has a `job_boards` row —
 * what tells the Roles tab's two empty states apart: a board that lists nothing open, from a
 * site that links no board at all. Reuses the same join `readOpenRoles` does, rather than
 * `profiles.board_sought_at`, which only ever says a site was read and never that a board was
 * found; see docs/adr/0029.
 *
 * Archived on both rows, exactly as `readOpenRoles` has it and for the same reasons: false for
 * an Archived Company Profile, and a board on an Archived Sibling is not a board this company
 * links. The two have to agree — a `true` here with no roles above is the tab's "this board
 * lists nothing open", which would be the wrong thing to say about roles that were hidden
 * rather than absent. See docs/adr/0031.
 */
export async function readHasJobBoard(
  db: Database,
  profileId: string,
): Promise<boolean> {
  const [found] = await db
    .select({ one: sql`1` })
    .from(profiles)
    .innerJoin(sibling, sameCompany(sibling))
    .innerJoin(jobBoards, eq(jobBoards.profileId, sibling.id))
    .where(
      and(eq(profiles.id, profileId), notArchived, rowNotArchived(sibling)),
    )
    .limit(1);

  return found !== undefined;
}

/** How a company's Open roles summarise, for the Deck's and the Watchlist's "Hiring" badge and
 * the Watchlist's two filters. */
export type HiringSummary = {
  readonly open: number;
  readonly internships: number;
  readonly bayArea: number;
};

/** What a Company Profile with no open postings carries. Every requested id that the app may
 * show gets an entry of its own, so a caller rarely needs this as a fallback; what it is for is
 * the id this refuses to answer about — an Archived one — read as the zero it counts as. */
export const EMPTY_HIRING_SUMMARY: HiringSummary = {
  open: 0,
  internships: 0,
  bayArea: 0,
};

/** A second Sibling alias, apart from `sibling` above: `readHiringSummary` runs its own join in
 * the same statement a caller might run `readOpenRoles` or `readHasJobBoard` in, inside one
 * `Promise.all`, and two aliases of `profiles` in the same query would collide. */
const hiringSibling = alias(profiles, "hiring_sibling");

/**
 * Every one of `profileIds`' open-role counts, in one query — not one per Profile, which is
 * what makes this safe for `readDeckPage` and the Watchlist to call for a whole page at once.
 * `open` and `internships` count a company's open postings and its open internships; `bayArea`
 * counts how many of `open` the board itself said were in the Bay Area, read from
 * `job_postings.is_bay_area` rather than re-derived from `location` — that derivation is
 * ingest's, done once, per docs/adr/0029.
 *
 * Every id in `profileIds` gets an entry, including one open to no roles: `sameCompany` always
 * answers for a Profile (a company of one, if nothing else), so the left join below always
 * matches at least the row itself, and `count` of a column with nothing to count is `0`, not a
 * missing row. The one id that gets none is an Archived one, below.
 *
 * Archived on both rows, as `readOpenRoles` and `readHasJobBoard` have it, and for the same two
 * reasons. `rowNotArchived` leaves an Archived Sibling out of the join, so this badge counts
 * what `readOpenRoles` would list and never more: a "Hiring" badge over a tab showing nothing is
 * worse than no badge. That predicate goes in the join condition rather than the `where`,
 * because this join is a left one and a `where` on the joined row is what would turn it back
 * into an inner join. `notArchived` then drops an Archived *requested* row, which belongs in the
 * `where` because that row is this query's own `from`. Neither caller hands one in —
 * `readDeckPage` and `readKeptProfiles` both apply the marker before they get here — so the
 * clause buys nothing today and states the rule anyway, the way the two functions above state it
 * for a caller arriving another way: an Archived id reads as `EMPTY_HIRING_SUMMARY` rather than
 * as its live Siblings' count, which is the one answer a hidden company must not give. See
 * docs/adr/0031.
 */
export async function readHiringSummary(
  db: Database,
  profileIds: readonly string[],
): Promise<Map<string, HiringSummary>> {
  if (profileIds.length === 0) {
    return new Map();
  }

  const rows = await db
    .select({
      profileId: profiles.id,
      open: sql<number>`count(${jobPostings.id}) filter (where ${jobPostings.closedAt} is null)`.mapWith(
        Number,
      ),
      internships:
        sql<number>`count(${jobPostings.id}) filter (where ${jobPostings.closedAt} is null and ${jobPostings.isInternship})`.mapWith(
          Number,
        ),
      bayArea:
        sql<number>`count(${jobPostings.id}) filter (where ${jobPostings.closedAt} is null and ${jobPostings.isBayArea})`.mapWith(
          Number,
        ),
    })
    .from(profiles)
    .leftJoin(
      hiringSibling,
      and(sameCompany(hiringSibling), rowNotArchived(hiringSibling)),
    )
    .leftJoin(jobPostings, eq(jobPostings.profileId, hiringSibling.id))
    .where(and(inArray(profiles.id, [...profileIds]), notArchived))
    .groupBy(profiles.id);

  return new Map(
    rows.map((row) => [
      row.profileId,
      { open: row.open, internships: row.internships, bayArea: row.bayArea },
    ]),
  );
}
