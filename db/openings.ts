import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  isNotNull,
  not,
  sql,
} from "drizzle-orm";

import { plainVisibleText } from "../lib/ingest/plain-visible-text";
import { notArchived } from "./archived";
import type { Database } from "./connection";
import type {
  LinkedBoardProvider,
  JobBoardStatus,
  JobPostingInput,
} from "./opening-input";
import { fromLiveSource } from "./retired-sources";
import { jobBoards, jobPostings, profiles } from "./schema";

/**
 * The database half of Open roles: which Company Profiles the run looks at, and the one write
 * path into `job_boards` and `job_postings`. See docs/adr/0029.
 *
 * Like the team-page enrichment and unlike a Source, this never inserts a Company Profile. It
 * only ever writes the board of one that already exists, so nothing here can deal the Deck a
 * second card for a company it already has.
 */

export type OpeningsCandidate = {
  readonly profileId: string;
  readonly name: string;
  readonly website: string;
  /**
   * The board already stored for this Company Profile, or null if none has ever been found.
   * A candidate with a board whose last check was `ok` is checked through the board's API and
   * its site is not read again; one with a `gone` board has its site read afresh, because a
   * board that has stopped answering is as likely to be a company that moved ATS as one that
   * stopped hiring. See `readOpenRoles` in `lib/ingest/openings-run.ts`.
   */
  readonly board: {
    readonly provider: LinkedBoardProvider;
    readonly board: string;
    /** The page the board was found on, carried through so a reused board keeps its link. */
    readonly boardUrl: string;
    readonly status: JobBoardStatus;
  } | null;
};

/**
 * Company Profiles with a website, never-checked first and then oldest check first, at most
 * `limit`.
 *
 * "Never checked" is a Profile with neither a `job_boards` row nor a `board_sought_at`: nobody
 * has read its site and no board of its has been asked for postings. The two are coalesced
 * rather than read one at a time because they are the two halves of the same question — when did
 * this company's Open roles last get looked at — and a Profile whose board is known has its
 * `checked_at` moving while its `board_sought_at` stays where the first site read left it.
 *
 * A row from a Retired Source is not taken: the Deck never deals it, so a posting read for it
 * would be one no reader can reach, and every candidate costs requests to somebody else's
 * server. The same rule News and the team-page enrichment follow — see docs/adr/0025.
 */
export async function selectOpeningsCandidates(
  db: Database,
  { limit }: { limit: number },
): Promise<OpeningsCandidate[]> {
  const rows = await db
    .select({
      profileId: profiles.id,
      name: profiles.name,
      website: profiles.website,
      provider: jobBoards.provider,
      board: jobBoards.board,
      boardUrl: jobBoards.boardUrl,
      status: jobBoards.status,
    })
    .from(profiles)
    .leftJoin(jobBoards, eq(jobBoards.profileId, profiles.id))
    .where(and(isNotNull(profiles.website), fromLiveSource, notArchived))
    .orderBy(
      sql`coalesce(${jobBoards.checkedAt}, ${profiles.boardSoughtAt}) asc nulls first`,
      asc(profiles.createdAt),
      asc(profiles.id),
    )
    .limit(limit);

  return rows.flatMap((row) =>
    row.website === null
      ? []
      : [
          {
            profileId: row.profileId,
            name: row.name,
            website: row.website,
            board:
              row.provider === null ||
              row.board === null ||
              row.boardUrl === null ||
              row.status === null
                ? null
                : {
                    provider: row.provider,
                    board: row.board,
                    boardUrl: row.boardUrl,
                    status: row.status,
                  },
          },
        ],
  );
}

/**
 * Records that a company's own site was read looking for a board, whatever came of it. Written
 * for a site that linked no board, for one `robots.txt` refused and for one whose board was
 * found alike: all three are "we looked", and without it the queue above would hand every run
 * the same never-checked companies for good. See `profiles.board_sought_at`.
 */
export async function recordBoardsSought(
  db: Database,
  { profileIds, at }: { profileIds: readonly string[]; at: Date },
): Promise<{ marked: number }> {
  if (profileIds.length === 0) {
    return { marked: 0 };
  }

  const marked = await db
    .update(profiles)
    .set({ boardSoughtAt: at })
    .where(inArray(profiles.id, [...profileIds]))
    .returning({ id: profiles.id });

  return { marked: marked.length };
}

export type BoardCheck = {
  readonly profileId: string;
  readonly provider: LinkedBoardProvider;
  readonly board: string;
  readonly boardUrl: string;
  /** `gone` for a board that answered 404, in which case `postings` is empty. */
  readonly status: JobBoardStatus;
  /** Every posting the board listed as open, in the order it listed them. */
  readonly postings: readonly JobPostingInput[];
};

export type BoardCheckResult = {
  /** Postings written as open by this check: inserted, or re-opened, or left open. */
  readonly open: number;
  /** Postings of this Company Profile the board no longer lists, closed by this check. */
  readonly closed: number;
  /** How many of `open` the board or its title calls an internship. */
  readonly internships: number;
};

/**
 * One check of one board, in one transaction, which is the three things the Ticket asks of it:
 *
 * 1. every listed posting is upserted on `(provider, external_id)`, with `closed_at` cleared, so
 *    a role pulled and re-posted is the row it already was rather than a second one;
 * 2. every posting of that Company Profile the board no longer lists has `closed_at` set, which
 *    is also what a board answering 404 does to all of them — a posting is never deleted, so
 *    ingest needs no `DELETE` on this table at all;
 * 3. `job_boards.checked_at` is set, so the queue above advances whatever the answer was.
 *
 * The close is scoped to the Company Profile rather than to the provider, so a company that
 * moved from one ATS to another has its old provider's postings closed by the first check of
 * the new board.
 *
 * `first_seen_at` is deliberately not in the update: ingest holds no grant on it, and the date a
 * posting was first read is not something a later run may rewrite.
 */
/**
 * One posting's `title` and `location` run through `plainVisibleText`, per Ticket #481: a
 * board's own page can carry the same hidden instruction text a company's description can, and
 * this is the one place every posting passes through on its way to `jobPostings`, written or
 * not. `title` is `notNull`, so a posting that sanitises to no visible text at all is left out
 * of the write entirely — never inserted, and closed like any posting the board no longer lists
 * in a way `recordBoardCheck` can act on, since it is no longer in `listed` below — rather than
 * writing a blank title the Roles tab would show as an empty link. `location` is nullable, so
 * sanitising it to empty drops it to null instead of dropping the whole posting, the same rule
 * `sanitizeCandidate` in `db/ingest.ts` applies to a Company Profile's own `location`.
 */
function sanitizePosting(posting: JobPostingInput): JobPostingInput | null {
  const title = plainVisibleText(posting.title);

  if (title === "") {
    return null;
  }

  const location =
    posting.location === null ? null : plainVisibleText(posting.location);

  return { ...posting, title, location: location === "" ? null : location };
}

export async function recordBoardCheck(
  db: Database,
  { check, at }: { check: BoardCheck; at: Date },
): Promise<BoardCheckResult> {
  return db.transaction(async (tx) => {
    await tx
      .insert(jobBoards)
      .values({
        profileId: check.profileId,
        provider: check.provider,
        board: check.board,
        boardUrl: check.boardUrl,
        checkedAt: at,
        status: check.status,
      })
      .onConflictDoUpdate({
        target: jobBoards.profileId,
        set: {
          provider: check.provider,
          board: check.board,
          boardUrl: check.boardUrl,
          checkedAt: at,
          status: check.status,
        },
      });

    // One statement cannot update the same row twice — Postgres refuses an `on conflict do
    // update` that would — so a board listing one posting under the same identifier twice costs
    // the duplicate rather than the whole check. Boards are not supposed to; scraped data is
    // hostile anyway. Sanitised, and a posting left with no visible title dropped, before the
    // dedupe: see `sanitizePosting`.
    const listedPostings = [
      ...new Map(
        check.postings
          .map((posting) => sanitizePosting(posting))
          .filter((posting): posting is JobPostingInput => posting !== null)
          .map((posting) => [posting.externalId, posting]),
      ).values(),
    ];

    if (listedPostings.length > 0) {
      await tx
        .insert(jobPostings)
        .values(
          listedPostings.map((posting) => ({
            profileId: check.profileId,
            provider: posting.provider,
            externalId: posting.externalId,
            title: posting.title,
            location: posting.location,
            employmentType: posting.employmentType,
            isInternship: posting.isInternship,
            isBayArea: posting.isBayArea,
            url: posting.url,
            postedAt: posting.postedAt,
            firstSeenAt: at,
          })),
        )
        .onConflictDoUpdate({
          target: [jobPostings.provider, jobPostings.externalId],
          set: {
            profileId: sql`excluded.profile_id`,
            title: sql`excluded.title`,
            location: sql`excluded.location`,
            employmentType: sql`excluded.employment_type`,
            isInternship: sql`excluded.is_internship`,
            isBayArea: sql`excluded.is_bay_area`,
            url: sql`excluded.url`,
            postedAt: sql`excluded.posted_at`,
            closedAt: null,
          },
        });
    }

    const listed = listedPostings.map((posting) => posting.externalId);

    const closed = await tx
      .update(jobPostings)
      .set({ closedAt: at })
      .where(
        and(
          eq(jobPostings.profileId, check.profileId),
          isNull(jobPostings.closedAt),
          listed.length === 0
            ? undefined
            : not(
                and(
                  eq(jobPostings.provider, check.provider),
                  inArray(jobPostings.externalId, listed),
                )!,
              ),
        ),
      )
      .returning({ id: jobPostings.id });

    return {
      open: listedPostings.length,
      closed: closed.length,
      internships: listedPostings.filter((posting) => posting.isInternship)
        .length,
    };
  });
}
