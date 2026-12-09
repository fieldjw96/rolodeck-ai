import { eq, gt, sql } from "drizzle-orm";

import {
  MIGRATION_LOCK_TIMEOUT,
  MIGRATION_STATEMENT_TIMEOUT,
} from "./bounded-timeouts";
import { stripTrailingDateTime } from "../lib/ingest/event-title";
import type { Database } from "./connection";
import { events, oneTimeBackfills } from "./schema";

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

export type EventTitleBackfillReport = {
  readonly changed: number;
  readonly unchanged: number;
  readonly scanned: number;
};

/**
 * Backfill for Ticket #491: strip trailing dates from Event titles already stored. Ticket #482
 * added `stripTrailingDateTime` and calls it in `persistEvents`, so leaked dates are stripped at
 * ingest going forward. This backfill applies the same function to rows already stored, running
 * in batches with keyset pagination so no transaction holds row locks on the entire `events`
 * table.
 *
 * Uses the same bounded-timeouts pattern as `db/plain-visible-text-backfill.ts`: `SET LOCAL`
 * on each transaction so a row lock held by the app or an ingest run fails fast instead of
 * hanging.
 */
export async function backfillEventTitleTrailingDate(
  db: Database,
  onBatchComplete?: (report: EventTitleBackfillReport) => void,
): Promise<EventTitleBackfillReport> {
  let totalChanged = 0;
  let totalUnchanged = 0;
  let totalScanned = 0;

  const BATCH_SIZE = 500;
  let lastId = "";
  let hasMore = true;

  while (hasMore) {
    await db.transaction(async (tx) => {
      await setBoundedTimeouts(tx);

      const query =
        lastId === ""
          ? tx
              .select({ id: events.id, name: events.name })
              .from(events)
              .orderBy(events.id)
              .limit(BATCH_SIZE)
          : tx
              .select({ id: events.id, name: events.name })
              .from(events)
              .where(gt(events.id, lastId))
              .orderBy(events.id)
              .limit(BATCH_SIZE);

      const batch = await query;

      if (batch.length === 0) {
        hasMore = false;
        return;
      }

      hasMore = batch.length === BATCH_SIZE;
      lastId = batch[batch.length - 1]!.id;

      // Calculate which rows need updating
      const toUpdate = batch.filter((row) => {
        const stripped = stripTrailingDateTime(row.name);
        return stripped !== row.name;
      });

      totalScanned += batch.length;
      totalChanged += toUpdate.length;
      totalUnchanged += batch.length - toUpdate.length;

      // Update all changed rows within the transaction (bounded by timeouts above)
      for (const row of toUpdate) {
        const stripped = stripTrailingDateTime(row.name);
        await tx
          .update(events)
          .set({ name: stripped })
          .where(eq(events.id, row.id));
      }
    });

    if (onBatchComplete) {
      onBatchComplete({
        changed: totalChanged,
        unchanged: totalUnchanged,
        scanned: totalScanned,
      });
    }
  }

  return {
    changed: totalChanged,
    unchanged: totalUnchanged,
    scanned: totalScanned,
  };
}

export const EVENT_TITLE_TRAILING_DATE_BACKFILL_V1 =
  "event-title-trailing-date-v1";

/** Whether the event title backfill has already completed before. */
export async function eventTitleBackfillHasRun(
  db: Database,
  markerName: string = EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
): Promise<boolean> {
  const [row] = await db
    .select({ name: oneTimeBackfills.name })
    .from(oneTimeBackfills)
    .where(eq(oneTimeBackfills.name, markerName));

  return row !== undefined;
}

/**
 * Run the backfill only if the marker hasn't been written yet. The marker is written only after
 * the backfill completes successfully, so a partial run leaves no marker and the next deploy
 * retries it.
 */
export async function backfillEventTitleTrailingDateOnce(
  db: Database,
  markerName: string = EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
  onBatchComplete?: (report: EventTitleBackfillReport) => void,
): Promise<EventTitleBackfillReport | null> {
  if (await eventTitleBackfillHasRun(db, markerName)) {
    return null;
  }

  const report = await backfillEventTitleTrailingDate(db, onBatchComplete);
  await db.insert(oneTimeBackfills).values({ name: markerName });
  return report;
}

/**
 * Format the backfill report for logging: counts only, no row content per CLAUDE.md.
 */
export function summariseEventTitleBackfill(
  report: EventTitleBackfillReport,
): string {
  return `events.name: scanned ${report.scanned}, changed ${report.changed}, unchanged ${report.unchanged}`;
}
