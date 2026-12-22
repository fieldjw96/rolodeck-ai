import { eq, gt, sql } from "drizzle-orm";

import { scoreNewsMatch } from "../lib/news/match";
import {
  MIGRATION_LOCK_TIMEOUT,
  MIGRATION_STATEMENT_TIMEOUT,
} from "./bounded-timeouts";
import type { Database } from "./connection";
import { newsItems, oneTimeBackfills, profiles } from "./schema";

const SET_LOCK_TIMEOUT = sql.raw(
  `SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`,
);
const SET_STATEMENT_TIMEOUT = sql.raw(
  `SET LOCAL statement_timeout = '${MIGRATION_STATEMENT_TIMEOUT}'`,
);

async function setBoundedTimeouts(tx: Database): Promise<void> {
  await tx.execute(SET_LOCK_TIMEOUT);
  await tx.execute(SET_STATEMENT_TIMEOUT);
}

export type NewsMatchRescoreReport = {
  readonly scanned: number;
  /** Re-scored to a different, still-positive confidence, and updated in place. */
  readonly rescored: number;
  /** Re-scored to zero. `persistNewsItems` never writes a zero-scored pair, so a row already
   * stored under the old rule could only reach zero by being removed here. */
  readonly removed: number;
  readonly unchanged: number;
};

/**
 * Backfill for Ticket #534: `lib/news/match.ts`'s `mentionStrength` no longer treats a mention
 * right after sentence- or list-ending punctuation as a proper noun merely for being
 * capitalised there, which is what let the AgentJam Launch HN post score above
 * `NEWS_DISPLAY_THRESHOLD` against Company Profile "Simplify" on the strength of the ordinary
 * sentence "2. Simplify OAuth handling for agents:". That rule change does nothing by itself
 * for a pair already stored: `persistNewsItems` only scores an article against a Company
 * Profile once — a fresh article against the whole Catalogue, or an existing Company Profile's
 * first run against every article read before it — so a `news_items` row from an earlier run is
 * never re-scored by a later one. See `lib/news/run.ts` and docs/adr/0022.
 *
 * This re-scores every stored `news_items` row against the matcher as it stands today. A row
 * whose score is unchanged is left alone; one whose new score is still positive is updated in
 * place, exactly as a later run's own update would rewrite it; one whose new score is exactly
 * zero is deleted, because `news_items` holds no zero-scored pairs by design (docs/adr/0022) and
 * nothing else would ever lower this row to match that rule.
 *
 * Batches by keyset pagination on `news_items.id`, the same shape
 * `backfillEventTitleTrailingDate` uses, so no transaction holds a lock on the whole table. Each
 * batch joins the attributed Company Profile's current name and Sector, which is what the
 * matcher itself reads.
 */
export async function rescoreNewsItems(
  db: Database,
  onBatchComplete?: (report: NewsMatchRescoreReport) => void,
): Promise<NewsMatchRescoreReport> {
  let totalScanned = 0;
  let totalRescored = 0;
  let totalRemoved = 0;
  let totalUnchanged = 0;

  const BATCH_SIZE = 500;
  let lastId = "";
  let hasMore = true;

  while (hasMore) {
    await db.transaction(async (tx) => {
      await setBoundedTimeouts(tx);

      const columns = {
        id: newsItems.id,
        title: newsItems.title,
        description: newsItems.description,
        confidence: newsItems.confidence,
        profileName: profiles.name,
        profileSector: profiles.sector,
      };

      const query =
        lastId === ""
          ? tx
              .select(columns)
              .from(newsItems)
              .innerJoin(profiles, eq(profiles.id, newsItems.profileId))
              .orderBy(newsItems.id)
              .limit(BATCH_SIZE)
          : tx
              .select(columns)
              .from(newsItems)
              .innerJoin(profiles, eq(profiles.id, newsItems.profileId))
              .where(gt(newsItems.id, lastId))
              .orderBy(newsItems.id)
              .limit(BATCH_SIZE);

      const batch = await query;

      if (batch.length === 0) {
        hasMore = false;
        return;
      }

      hasMore = batch.length === BATCH_SIZE;
      lastId = batch[batch.length - 1]!.id;
      totalScanned += batch.length;

      for (const row of batch) {
        const rescored = scoreNewsMatch(
          { name: row.profileName, sector: row.profileSector },
          { title: row.title, description: row.description },
        );

        if (rescored === row.confidence) {
          totalUnchanged += 1;
        } else if (rescored === 0) {
          await tx.delete(newsItems).where(eq(newsItems.id, row.id));
          totalRemoved += 1;
        } else {
          await tx
            .update(newsItems)
            .set({ confidence: rescored })
            .where(eq(newsItems.id, row.id));
          totalRescored += 1;
        }
      }
    });

    if (onBatchComplete) {
      onBatchComplete({
        scanned: totalScanned,
        rescored: totalRescored,
        removed: totalRemoved,
        unchanged: totalUnchanged,
      });
    }
  }

  return {
    scanned: totalScanned,
    rescored: totalRescored,
    removed: totalRemoved,
    unchanged: totalUnchanged,
  };
}

export const NEWS_MATCH_RESCORE_V1 = "news-match-rescore-v1";

/**
 * Ticket #547: the matcher's fix for a Company Profile whose own name carries no capital letter
 * does nothing by itself for a `news_items` row already stored under the old rule — the two Show
 * HN posts about idler games attributed to "idler" among them — for the same reason
 * `NEWS_MATCH_RESCORE_V1` exists: a stored row is never re-scored by a later News run on its own.
 * `NEWS_MATCH_RESCORE_V1` has already run in production, so cleaning these up needs the same
 * rescore run once more, under a second marker.
 */
export const NEWS_MATCH_RESCORE_V2 = "news-match-rescore-v2";

/** Whether `rescoreNewsItems` has already completed, under this marker, before. */
export async function newsMatchRescoreHasRun(
  db: Database,
  markerName: string = NEWS_MATCH_RESCORE_V1,
): Promise<boolean> {
  const [row] = await db
    .select({ name: oneTimeBackfills.name })
    .from(oneTimeBackfills)
    .where(eq(oneTimeBackfills.name, markerName));

  return row !== undefined;
}

/**
 * Runs the rescore only if the marker has not been written yet. The marker is written only
 * after the rescore completes successfully, so a deploy that fails partway through leaves no
 * marker and the next one retries the whole (idempotent) rescore rather than skipping it
 * half-done.
 */
export async function rescoreNewsItemsOnce(
  db: Database,
  markerName: string = NEWS_MATCH_RESCORE_V1,
  onBatchComplete?: (report: NewsMatchRescoreReport) => void,
): Promise<NewsMatchRescoreReport | null> {
  if (await newsMatchRescoreHasRun(db, markerName)) {
    return null;
  }

  const report = await rescoreNewsItems(db, onBatchComplete);
  await db.insert(oneTimeBackfills).values({ name: markerName });
  return report;
}

/** Counts only, no row content, per CLAUDE.md. */
export function summariseNewsMatchRescore(
  report: NewsMatchRescoreReport,
): string {
  return (
    `news_items: scanned ${report.scanned}, rescored ${report.rescored}, ` +
    `removed ${report.removed}, unchanged ${report.unchanged}`
  );
}
