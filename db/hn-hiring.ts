import { and, eq, inArray, isNull, not, sql } from "drizzle-orm";

import { plainVisibleText } from "../lib/ingest/plain-visible-text";
import type { HiringMatchProfile } from "../lib/ingest/hn-hiring-match";
import { notArchived } from "./archived";
import type { Database } from "./connection";
import { HACKER_NEWS_PROVIDER, type JobPostingInput } from "./opening-input";
import { fromLiveSource } from "./retired-sources";
import { jobPostings, profiles } from "./schema";

/**
 * The database half of the Hacker News "Who is hiring?" Source: which Company Profiles a posting
 * may be attached to, and the one write path for the postings that matched. See docs/adr/0037,
 * which amends docs/adr/0029.
 *
 * Like the team-page enrichment and unlike a company Source, this never inserts a Company
 * Profile, and unlike `db/openings.ts` it writes no `job_boards` row: the thread is not one
 * company's board, so there is no board to re-check and nothing for `job_boards.board` to hold.
 * It writes `job_postings` and nothing else.
 */

/**
 * Every Company Profile a posting may be attached to: its `name_key` and its `website_host`, the
 * two columns docs/adr/0028's identity rule compares. Both are generated stored columns, so what
 * matching reads cannot disagree with the name and website the row carries.
 *
 * A row from a Retired Source or an Archived company is left out, for the reason
 * `selectOpeningsCandidates` leaves it out of the board queue: the Deck never deals it and
 * `readOpenRoles` hides its postings, so a posting attached to one would be a row no reader can
 * reach — and, worse, one that the thread's next month could not close through a Profile anybody
 * sees. See docs/adr/0025 and docs/adr/0031.
 */
export async function readHiringMatchProfiles(
  db: Database,
): Promise<HiringMatchProfile[]> {
  const rows = await db
    .select({
      profileId: profiles.id,
      nameKey: profiles.nameKey,
      websiteHost: profiles.websiteHost,
    })
    .from(profiles)
    .where(and(fromLiveSource, notArchived));

  // `name_key` is generated from `name`, which is `NOT NULL`, so it is never null in practice;
  // a row Postgres somehow left without one is left out rather than given an empty key that
  // could match a posting whose own name key is empty.
  return rows.flatMap((row) =>
    row.nameKey === null
      ? []
      : [
          {
            profileId: row.profileId,
            nameKey: row.nameKey,
            websiteHost: row.websiteHost,
          },
        ],
  );
}

/** One matched posting, as the write path takes it. */
export type MatchedPosting = {
  readonly profileId: string;
  readonly posting: JobPostingInput;
};

export type HnHiringWriteResult = {
  /** Postings written as open by this run: inserted, or re-opened, or left open. */
  readonly open: number;
  /** Postings of an earlier month's thread this run closed. */
  readonly closed: number;
  /** How many of `open` the title rule calls an internship. */
  readonly internships: number;
};

/**
 * One posting's `title` and `location` through `plainVisibleText`, exactly as `sanitizePosting`
 * in `db/openings.ts` does it and for the same reason (Ticket #481): a posting a stranger typed
 * can carry hidden instruction text, and this is the one place every one of them passes through
 * on its way to `job_postings`. A title that sanitises to nothing is left out of the write
 * entirely rather than stored as a blank link, which also closes it, since it is then not among
 * the postings this run listed.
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

/**
 * One reading of one thread, in one transaction:
 *
 * 1. every matched posting is upserted on `(provider, external_id)` with `external_id` the
 *    comment's own id and `closed_at` cleared, so re-reading the same thread writes no new row —
 *    which is the whole of this Source's idempotence, since a comment's id is the posting's
 *    identity and the monthly run reads the same thread twice in the days after it is posted;
 * 2. every `hacker-news` posting still open that this thread does not list has `closed_at` set.
 *    An earlier month's thread is not re-read, so its postings are exactly the ones missing from
 *    the latest, and a company that has stopped saying it is hiring stops showing as hiring. A
 *    posting is never deleted, per docs/adr/0029, so `rolodeck_ingest` still needs no `DELETE`.
 *
 * The close is scoped to this provider and nothing else: a company's Ashby board and its HN
 * posting are two Sources saying two things, and reading one must not close the other's rows.
 * It is deliberately *not* scoped to a Company Profile either, the way `recordBoardCheck`'s is:
 * the unit read here is the thread, not one company's board, so a company that posted in
 * November and not in December is closed by December's run without its Profile being looked at.
 *
 * `first_seen_at` is not in the update, as on every other path into this table: ingest holds no
 * grant on it, and when a posting was first read is not something a later run may rewrite.
 */
export async function recordHnHiringPostings(
  db: Database,
  { postings, at }: { postings: readonly MatchedPosting[]; at: Date },
): Promise<HnHiringWriteResult> {
  return db.transaction(async (tx) => {
    // One statement cannot update the same row twice, so two matches claiming one comment id
    // would cost the whole insert rather than the duplicate. The thread states one posting per
    // comment and matching attaches each to one Company Profile, so this is defence rather than
    // a case that arises; scraped data is hostile anyway.
    const listed = [
      ...new Map(
        postings
          .flatMap((matched) => {
            const posting = sanitizePosting(matched.posting);
            return posting === null
              ? []
              : [{ profileId: matched.profileId, posting }];
          })
          .map((matched) => [matched.posting.externalId, matched]),
      ).values(),
    ];

    if (listed.length > 0) {
      await tx
        .insert(jobPostings)
        .values(
          listed.map(({ profileId, posting }) => ({
            profileId,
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

    const externalIds = listed.map(({ posting }) => posting.externalId);

    const closed = await tx
      .update(jobPostings)
      .set({ closedAt: at })
      .where(
        and(
          eq(jobPostings.provider, HACKER_NEWS_PROVIDER),
          isNull(jobPostings.closedAt),
          externalIds.length === 0
            ? undefined
            : not(inArray(jobPostings.externalId, externalIds)),
        ),
      )
      .returning({ id: jobPostings.id });

    return {
      open: listed.length,
      closed: closed.length,
      internships: listed.filter(({ posting }) => posting.isInternship).length,
    };
  });
}
