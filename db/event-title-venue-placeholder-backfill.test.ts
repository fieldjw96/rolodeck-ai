// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  backfillEventTitleVenuePlaceholder,
  backfillEventTitleVenuePlaceholderOnce,
  EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
  eventTitleVenuePlaceholderBackfillHasRun,
  summariseEventTitleVenuePlaceholderBackfill,
} from "./event-title-venue-placeholder-backfill";
import { events, oneTimeBackfills } from "./schema";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";

const PLACEHOLDER_TITLE =
  "Venue Placeholder – Spaceship (Jan 9) – Lifespan.io Longevity Biotech Pitch Day - Members Only - Members Only";
const CLEAN_TITLE = "Lifespan.io Longevity Biotech Pitch Day - Members Only";

let scratch: ScratchDb;

beforeAll(async () => {
  scratch = await createScratchDb();
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(events);
  await scratch.db.delete(oneTimeBackfills);
});

async function insertEvent(name: string): Promise<string> {
  const [row] = await scratch.db
    .insert(events)
    .values({
      source: "luma-frontier-tower-sf",
      externalId: `test-${Math.random()}`,
      name,
      startDate: "2026-01-09",
      location: "Spaceship, San Francisco, CA",
      url: "https://luma.com/frontier-pitch-day",
    })
    .returning({ id: events.id });

  return row!.id;
}

describe("event title Venue Placeholder backfill", () => {
  it("cleans a stored Venue Placeholder title with a doubled Members Only suffix", async () => {
    const id = await insertEvent(PLACEHOLDER_TITLE);

    await backfillEventTitleVenuePlaceholder(scratch.db);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe(CLEAN_TITLE);
  });

  it("leaves unchanged a title with no placeholder prefix or doubled suffix", async () => {
    const id = await insertEvent("Founders Mixer - Members Only");

    await backfillEventTitleVenuePlaceholder(scratch.db);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe("Founders Mixer - Members Only");
  });

  it("leaves other placeholder wording out of scope alone", async () => {
    const id = await insertEvent(
      "PLACEHOLDER - Cafe 2035 - San Francisco Launch - Members Only",
    );

    await backfillEventTitleVenuePlaceholder(scratch.db);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe(
      "PLACEHOLDER - Cafe 2035 - San Francisco Launch - Members Only",
    );
  });

  it("reports correct counts", async () => {
    await insertEvent(PLACEHOLDER_TITLE);
    await insertEvent("Founders Mixer - Members Only");
    await insertEvent("Another Event");

    const report = await backfillEventTitleVenuePlaceholder(scratch.db);

    expect(report.scanned).toBe(3);
    expect(report.changed).toBe(1);
    expect(report.unchanged).toBe(2);
  });

  it("is idempotent: second run changes nothing", async () => {
    const id = await insertEvent(PLACEHOLDER_TITLE);

    const report1 = await backfillEventTitleVenuePlaceholder(scratch.db);
    expect(report1.changed).toBe(1);

    const report2 = await backfillEventTitleVenuePlaceholder(scratch.db);
    expect(report2.changed).toBe(0);
    expect(report2.unchanged).toBe(1);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe(CLEAN_TITLE);
  });

  it("skips backfill, and never scans events, when the marker is present", async () => {
    await insertEvent(PLACEHOLDER_TITLE);

    await scratch.db
      .insert(oneTimeBackfills)
      .values({ name: EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1 });

    const report = await backfillEventTitleVenuePlaceholderOnce(
      scratch.db,
      EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
    );

    expect(report).toBeNull();

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events);

    expect(result?.name).toBe(PLACEHOLDER_TITLE);
  });

  it("writes marker after successful backfill", async () => {
    await insertEvent(PLACEHOLDER_TITLE);

    const report = await backfillEventTitleVenuePlaceholderOnce(
      scratch.db,
      EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
    );

    expect(report).not.toBeNull();

    const hasRun = await eventTitleVenuePlaceholderBackfillHasRun(
      scratch.db,
      EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
    );
    expect(hasRun).toBe(true);
  });

  it("retries an interrupted run, which wrote no marker, and the later run completes it", async () => {
    const id = await insertEvent(PLACEHOLDER_TITLE);

    // First run, without marker write (simulating an interruption after the scan committed).
    await backfillEventTitleVenuePlaceholder(scratch.db);

    // Reset the title to test a run interrupted before the marker was written.
    await scratch.db
      .update(events)
      .set({ name: PLACEHOLDER_TITLE })
      .where(eq(events.id, id));

    const report = await backfillEventTitleVenuePlaceholderOnce(
      scratch.db,
      EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
    );

    expect(report).not.toBeNull();
    expect(report?.changed).toBe(1);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe(CLEAN_TITLE);

    const hasRun = await eventTitleVenuePlaceholderBackfillHasRun(
      scratch.db,
      EVENT_TITLE_VENUE_PLACEHOLDER_BACKFILL_V1,
    );
    expect(hasRun).toBe(true);
  });

  it("formats summary without row content", () => {
    const report = {
      scanned: 1000,
      changed: 6,
      unchanged: 994,
    };

    const summary = summariseEventTitleVenuePlaceholderBackfill(report);

    expect(summary).toBe("events.name: scanned 1000, changed 6, unchanged 994");
    expect(summary).not.toContain("Venue Placeholder");
    expect(summary).not.toContain("Members Only");
  });
});
