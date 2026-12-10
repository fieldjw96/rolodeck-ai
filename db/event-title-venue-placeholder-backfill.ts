import { eq, gt, sql } from "drizzle-orm";

import {
  MIGRATION_LOCK_TIMEOUT,
  MIGRATION_STATEMENT_TIMEOUT,
} from "./bounded-timeouts";
import { cleanEventTitle } from "../lib/ingest/event-title";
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

export type EventTitleVenuePlaceholderBackfillReport = {
  readonly changed: number;
  readonly unchanged: number;
  readonly scanned: number;
};

/**
 * Backfill for Ticket #494: apply `cleanEventTitle` — stripping a leading Luma `Venue
 * Placeholder – <venue> (<Mon D>) – ` prefix and collapsing a doubled trailing ` - Members
 * Only - Members Only` — to Event titles already stored. `sanitizeEventInput` in
 * `db/events.ts` calls `cleanEventTitle` going forward, so this applies the same function to
 * rows a Source stated before that change shipped.
 *
 * Its own module, structured the same as `db/event-title-backfill.ts` (Ticket #491): keyset
 * batches by `id` so no transaction holds row locks on the entire `events` table, one short
 * transaction per batch, and the same `SET LOCAL lock_timeout`/`statement_timeout` bound every
 * migrate-step transaction in this repo takes.
 */
export async function backfillEventTitleVenuePlaceholder(
  db: Database,
  onBatchComplete?: (report: EventTitleVenuePlaceholderBackfillReport) => void,
): Promise<EventTitleVenuePlaceholderBackfillReport> {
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

      const toUpdate = batch.filter((row) => {
        const cleaned = cleanEventTitle(row.name);
        return cleaned !== row.name;
      });

      totalScanned += batch.length;
      totalChanged += toUpdate.length;
      totalUnchanged += batch.length - toUpdate.length;

      for (const row of toUpdate) {
        const cleaned = cleanEventTitle(row.name);
        await tx
          .update(events)
          .set({ name: cleaned })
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

export const EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1 =
  "event-title-venue-placeholder-v1";

/** Whether the Venue Placeholder backfill has already completed before, under this marker. */
export async function eventTitleVenuePlaceholderBackfillHasRun(
  db: Database,
  markerName: string = EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
): Promise<boolean> {
  const [row] = await db
    .select({ name: oneTimeBackfills.name })
    .from(oneTimeBackfills)
    .where(eq(oneTimeBackfills.name, markerName));

  return row !== undefined;
}

/**
 * Run the backfill only if the marker hasn't been written yet. The marker is written only
 * after every batch above has committed — that is, only once `backfillEventTitleVenuePlaceholder`
 * has returned without throwing — so a run interrupted partway leaves no marker and the next
 * deploy retries the whole (idempotent) backfill rather than skipping it half-done.
 */
export async function backfillEventTitleVenuePlaceholderOnce(
  db: Database,
  markerName: string = EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
  onBatchComplete?: (report: EventTitleVenuePlaceholderBackfillReport) => void,
): Promise<EventTitleVenuePlaceholderBackfillReport | null> {
  if (await eventTitleVenuePlaceholderBackfillHasRun(db, markerName)) {
    return null;
  }

  const report = await backfillEventTitleVenuePlaceholder(db, onBatchComplete);
  await db.insert(oneTimeBackfills).values({ name: markerName });
  return report;
}

/**
 * Format the backfill report for logging: counts only, no row content per CLAUDE.md.
 */
export function summariseEventTitleVenuePlaceholderBackfill(
  report: EventTitleVenuePlaceholderBackfillReport,
): string {
  return `events.name: scanned ${report.scanned}, changed ${report.changed}, unchanged ${report.unchanged}`;
}
