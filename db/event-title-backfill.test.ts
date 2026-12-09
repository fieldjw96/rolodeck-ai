// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  backfillEventTitleTrailingDate,
  backfillEventTitleTrailingDateOnce,
  EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
  eventTitleBackfillHasRun,
  summariseEventTitleBackfill,
} from "./event-title-backfill";
import { events, oneTimeBackfills } from "./schema";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";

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
      source: "test",
      externalId: `test-${Math.random()}`,
      name,
      startDate: "2026-12-07",
      location: "Test Venue",
      url: "https://example.com",
    })
    .returning({ id: events.id });

  return row!.id;
}

describe("event title trailing date backfill", () => {
  it("strips trailing date from Meta title", async () => {
    const id = await insertEvent(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
    );

    await backfillEventTitleTrailingDate(scratch.db);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure",
    );
  });

  it("leaves unchanged a title with month and day only", async () => {
    const id = await insertEvent("Hack Night, Dec 7");

    await backfillEventTitleTrailingDate(scratch.db);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe("Hack Night, Dec 7");
  });

  it("leaves unchanged a title with date at the start", async () => {
    const id = await insertEvent("December 2026 Roundup");

    await backfillEventTitleTrailingDate(scratch.db);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe("December 2026 Roundup");
  });

  it("reports correct counts", async () => {
    await insertEvent(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
    );
    await insertEvent("Hack Night, Dec 7");
    await insertEvent("Another Event");

    const report = await backfillEventTitleTrailingDate(scratch.db);

    expect(report.scanned).toBe(3);
    expect(report.changed).toBe(1);
    expect(report.unchanged).toBe(2);
  });

  it("is idempotent: second run changes nothing", async () => {
    const id = await insertEvent(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
    );

    // First run
    const report1 = await backfillEventTitleTrailingDate(scratch.db);
    expect(report1.changed).toBe(1);

    // Second run
    const report2 = await backfillEventTitleTrailingDate(scratch.db);
    expect(report2.changed).toBe(0);
    expect(report2.unchanged).toBe(1);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure",
    );
  });

  it("skips backfill when marker is present", async () => {
    await insertEvent(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
    );

    // Insert marker manually
    await scratch.db
      .insert(oneTimeBackfills)
      .values({ name: EVENT_TITLE_TRAILING_DATE_BACKFILL_V1 });

    const report = await backfillEventTitleTrailingDateOnce(
      scratch.db,
      EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
    );

    expect(report).toBeNull();

    // Event should still have trailing date
    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events);

    expect(result?.name).toBe(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
    );
  });

  it("writes marker after successful backfill", async () => {
    await insertEvent(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
    );

    const report = await backfillEventTitleTrailingDateOnce(
      scratch.db,
      EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
    );

    expect(report).not.toBeNull();

    const hasRun = await eventTitleBackfillHasRun(
      scratch.db,
      EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
    );
    expect(hasRun).toBe(true);
  });

  it("retries interrupted run without marker", async () => {
    const id = await insertEvent(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
    );

    // First run, without marker write (simulating interruption)
    await backfillEventTitleTrailingDate(scratch.db);

    // Reset the title to test partial completion
    await scratch.db
      .update(events)
      .set({
        name: "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
      })
      .where(eq(events.id, id));

    // Second run should retry and succeed
    const report = await backfillEventTitleTrailingDateOnce(
      scratch.db,
      EVENT_TITLE_TRAILING_DATE_BACKFILL_V1,
    );

    expect(report).not.toBeNull();
    expect(report?.changed).toBe(1);

    const [result] = await scratch.db
      .select({ name: events.name })
      .from(events)
      .where(eq(events.id, id));

    expect(result?.name).toBe(
      "A Priority Queue Became the Backbone of Meta's AI Infrastructure",
    );
  });

  it("formats summary without row content", () => {
    const report = {
      scanned: 1000,
      changed: 42,
      unchanged: 958,
    };

    const summary = summariseEventTitleBackfill(report);

    expect(summary).toBe(
      "events.name: scanned 1000, changed 42, unchanged 958",
    );
    expect(summary).not.toContain("Mon, Dec 7");
  });
});
