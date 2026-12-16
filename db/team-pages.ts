import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { notArchived } from "./archived";
import type { Database } from "./connection";
import { sameCompany } from "./deck";
import type { Founder } from "./profile-input";
import { fromLiveSource } from "./retired-sources";
import { profiles } from "./schema";

/**
 * A Profile's Siblings: the rows sharing its `company_id` — one company more than one Source
 * found, per docs/adr/0008. Read here only to check whether one of them already states
 * `founders`; see `selectTeamPageCandidates` below. Nothing here merges a Sibling's row.
 */
const sibling = alias(profiles, "sibling");

/**
 * The database half of the team-page enrichment: which Company Profiles it reads a site for,
 * and what it writes back. See docs/adr/0016.
 *
 * It only ever updates rows that exist, and never inserts one. This is not a Source: ADR 0008
 * makes `source` part of a Company Profile's identity, so writing what a company's own site
 * says as a Source would deal the Deck a second card for a company it already has.
 */

export type TeamPageCandidate = {
  readonly profileId: string;
  readonly name: string;
  readonly website: string;
};

/**
 * How long a site that has been read stays out of the queue. Long enough that a run does not
 * spend its quota re-reading pages it read last week, and short enough that a company which
 * publishes a team page after launch is found within a month or so.
 */
export const TEAM_PAGE_RETRY_AFTER_DAYS = 30;

/**
 * Company Profiles that state no founders and do have a website, never-read first and then
 * oldest attempt first, at most `limit`. A Profile read within `TEAM_PAGE_RETRY_AFTER_DAYS`
 * is not taken at all, and neither is one whose Sibling already states `founders` — `db/deck.ts`
 * would deal that Sibling's team from the row already in hand, so reading this company's site a
 * second time would only duplicate what the Deck can already fill.
 *
 * Neither is a row from a Retired Source: a model reads each candidate's site, so every row in
 * this queue costs money, and a row the Deck will never deal has no card for a team to appear on
 * (docs/adr/0025), and an Archived row the same (docs/adr/0031). `fromLiveSource` is on the
 * candidate and deliberately not on the Sibling
 * `notExists` below — a retired Sibling that already states `founders` still answers the question
 * that clause asks, because the Deck's fill rule will still deal its team.
 */
export async function selectTeamPageCandidates(
  db: Database,
  { limit, now = new Date() }: { limit: number; now?: Date },
): Promise<TeamPageCandidate[]> {
  const retryBefore = new Date(
    now.getTime() - TEAM_PAGE_RETRY_AFTER_DAYS * 24 * 60 * 60 * 1000,
  );

  const rows = await db
    .select({
      profileId: profiles.id,
      name: profiles.name,
      website: profiles.website,
    })
    .from(profiles)
    .where(
      and(
        isNull(profiles.founders),
        isNotNull(profiles.website),
        fromLiveSource,
        // Nor an Archived row, for the same reason and with the same care about the Sibling
        // clause below: a card nobody is dealt is not worth a model's reading of a website.
        // See docs/adr/0031.
        notArchived,
        or(
          isNull(profiles.foundersSoughtAt),
          lt(profiles.foundersSoughtAt, retryBefore),
        ),
        notExists(
          db
            .select({ found: sql`1` })
            .from(sibling)
            .where(and(sameCompany(sibling), isNotNull(sibling.founders))),
        ),
      ),
    )
    .orderBy(
      sql`${profiles.foundersSoughtAt} asc nulls first`,
      asc(profiles.createdAt),
      asc(profiles.id),
    )
    .limit(limit);

  return rows.flatMap((row) =>
    row.website === null ? [] : [{ ...row, website: row.website }],
  );
}

/**
 * How many consecutive runs a read candidate may go unanswered by the model before the run
 * itself gives up on it and records the attempt. Without a cap, a company whose site keeps
 * costing the model's turns before it can write an answer would be re-read and resent to the
 * model every day for nothing. See Ticket #493.
 */
export const TEAM_PAGE_UNANSWERED_RUN_LIMIT = 3;

export type TeamPageResult =
  | {
      readonly profileId: string;
      readonly outcome: "answered";
      /** What the page stated, or null when it was read, or refused, and named nobody. */
      readonly founders: readonly Founder[] | null;
    }
  | {
      readonly profileId: string;
      /** The model wrote no answer for this company's file at all. */
      readonly outcome: "unanswered";
    };

/**
 * Records one run's attempts: every answered Profile in `results` is marked as read at `at`,
 * and those with founders get them, attributed `enriched`. An unanswered one instead has its
 * `founders_unanswered_runs` counter bumped, and is only marked read at `at` once that counter
 * reaches `TEAM_PAGE_UNANSWERED_RUN_LIMIT` — which also resets the counter, so the next cycle
 * starts clean. Returns how many Profiles gained founders.
 *
 * Every write is conditional on `founders` still being null, in the statement itself, so a
 * Profile a Source stated a team for between the read and this write is never touched,
 * whatever the page said: this fills gaps and never corrects a Source. One transaction, so the
 * count describes the table as it now is.
 */
export async function recordTeamPageResults(
  db: Database,
  { results, at }: { results: readonly TeamPageResult[]; at: Date },
): Promise<{ updated: number }> {
  return db.transaction(async (tx) => {
    let updated = 0;

    for (const result of results) {
      const stillAGap = and(
        eq(profiles.id, result.profileId),
        isNull(profiles.founders),
      );

      if (result.outcome === "unanswered") {
        const [row] = await tx
          .update(profiles)
          .set({
            foundersUnansweredRuns: sql`${profiles.foundersUnansweredRuns} + 1`,
          })
          .where(stillAGap)
          .returning({ runs: profiles.foundersUnansweredRuns });

        if (row !== undefined && row.runs >= TEAM_PAGE_UNANSWERED_RUN_LIMIT) {
          await tx
            .update(profiles)
            .set({ foundersSoughtAt: at, foundersUnansweredRuns: 0 })
            .where(stillAGap);
        }
        continue;
      }

      if (result.founders === null || result.founders.length === 0) {
        await tx
          .update(profiles)
          .set({ foundersSoughtAt: at, foundersUnansweredRuns: 0 })
          .where(stillAGap);
        continue;
      }

      const written = await tx
        .update(profiles)
        .set({
          founders: [...result.founders],
          provenance: sql`jsonb_set(${profiles.provenance}, '{founders}', '"enriched"')`,
          foundersSoughtAt: at,
          foundersUnansweredRuns: 0,
        })
        .where(stillAGap)
        .returning({ id: profiles.id });

      updated += written.length;
    }

    return { updated };
  });
}
