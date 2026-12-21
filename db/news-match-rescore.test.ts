// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  newsMatchRescoreHasRun,
  NEWS_MATCH_RESCORE_V1,
  rescoreNewsItems,
  rescoreNewsItemsOnce,
  summariseNewsMatchRescore,
} from "./news-match-rescore";
import { newsItems, oneTimeBackfills, profiles } from "./schema";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";
import { seedProfiles } from "./testing/seed-profiles";

let scratch: ScratchDb;

beforeAll(async () => {
  scratch = await createScratchDb();
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(newsItems);
  await scratch.db.delete(profiles);
  await scratch.db.delete(oneTimeBackfills);
});

async function profileNamed(name: string, sector = "fintech"): Promise<string> {
  const [id] = await seedProfiles(scratch.db, { count: 1, sector });
  await scratch.db.update(profiles).set({ name }).where(eq(profiles.id, id!));
  return id!;
}

async function insertNewsItem(
  profileId: string,
  overrides: Partial<{
    title: string;
    description: string | null;
    confidence: number;
    url: string;
  }> = {},
): Promise<void> {
  await scratch.db.insert(newsItems).values({
    profileId,
    title: "Headline",
    description: "A standfirst.",
    url: "https://news.example/articles/1",
    publishedAt: new Date("2026-12-01T00:00:00Z"),
    sourceName: "The Example Times",
    confidence: 0.9,
    ...overrides,
  });
}

describe("rescoreNewsItems", () => {
  it("leaves a row whose score is unchanged alone", async () => {
    const ramp = await profileNamed("Ramp");
    await insertNewsItem(ramp, {
      title: "Ramp raises $150 million to expand its corporate card platform",
      description: "The fintech startup's valuation climbs to $13 billion.",
      confidence: 0.85,
    });

    const report = await rescoreNewsItems(scratch.db);

    expect(report).toEqual({
      scanned: 1,
      rescored: 0,
      removed: 0,
      unchanged: 1,
    });

    const [row] = await scratch.db.select().from(newsItems);
    expect(row?.confidence).toBe(0.85);
  });

  it("updates a row whose re-scored confidence is different but still positive", async () => {
    const ramp = await profileNamed("Ramp");
    await insertNewsItem(ramp, {
      title: "Ramp raises $150 million to expand its corporate card platform",
      description: "The fintech startup's valuation climbs to $13 billion.",
      // Stale: the matcher would score this pair 0.85 today.
      confidence: 0.5,
    });

    const report = await rescoreNewsItems(scratch.db);

    expect(report).toEqual({
      scanned: 1,
      rescored: 1,
      removed: 0,
      unchanged: 0,
    });

    const [row] = await scratch.db.select().from(newsItems);
    expect(row?.confidence).toBe(0.85);
  });

  it("deletes a row whose re-scored confidence is exactly zero, which an update could never express", async () => {
    const quiet = await profileNamed("Quietco");
    await insertNewsItem(quiet, {
      title: "Five unrelated startups to watch this year",
      description: "None of them are named here.",
      confidence: 0.75,
    });

    const report = await rescoreNewsItems(scratch.db);

    expect(report).toEqual({
      scanned: 1,
      rescored: 0,
      removed: 1,
      unchanged: 0,
    });
    expect(await scratch.db.select().from(newsItems)).toEqual([]);
  });

  it("re-scores every row across more than one batch", async () => {
    const quiet = await profileNamed("Quietco");

    for (let day = 0; day < 3; day += 1) {
      await insertNewsItem(quiet, {
        url: `https://news.example/articles/${day}`,
        title: "Five unrelated startups to watch this year",
        description: "None of them are named here.",
        confidence: 0.75,
      });
    }

    const report = await rescoreNewsItems(scratch.db);

    expect(report).toEqual({
      scanned: 3,
      rescored: 0,
      removed: 3,
      unchanged: 0,
    });
  });

  it("reads the Company Profile's current name and Sector, not what the row was first scored against", async () => {
    // Seeded as a name the article does not mention at all, then renamed to one it does — the
    // matcher reads the Profile as it stands today, exactly as a later News run would.
    const renamed = await profileNamed("Nothing In Particular");
    await insertNewsItem(renamed, {
      title: "Ramp raises $150 million to expand its corporate card platform",
      description: "The fintech startup's valuation climbs to $13 billion.",
      confidence: 0.75,
    });
    await scratch.db
      .update(profiles)
      .set({ name: "Ramp" })
      .where(eq(profiles.id, renamed));

    const report = await rescoreNewsItems(scratch.db);

    expect(report.rescored).toBe(1);
    const [row] = await scratch.db.select().from(newsItems);
    expect(row?.confidence).toBe(0.85);
  });
});

describe("rescoreNewsItemsOnce", () => {
  it("writes the marker after a successful run, and skips a second one", async () => {
    const quiet = await profileNamed("Quietco");
    await insertNewsItem(quiet, { confidence: 0.75 });

    expect(await newsMatchRescoreHasRun(scratch.db)).toBe(false);

    const first = await rescoreNewsItemsOnce(scratch.db);
    expect(first).not.toBeNull();
    expect(await newsMatchRescoreHasRun(scratch.db)).toBe(true);

    // A later deploy's own call: the marker already says this ran, so nothing is rescanned.
    await insertNewsItem(quiet, {
      url: "https://news.example/articles/2",
      confidence: 0.75,
    });
    const second = await rescoreNewsItemsOnce(scratch.db);
    expect(second).toBeNull();

    const rows = await scratch.db.select().from(newsItems);
    expect(rows).toHaveLength(1);
  });

  it("retries a run that never reached the marker", async () => {
    const quiet = await profileNamed("Quietco");
    await insertNewsItem(quiet, { confidence: 0.75 });

    // Simulates an interrupted deploy: the rescore ran, but the marker was never written.
    await rescoreNewsItems(scratch.db);
    await insertNewsItem(quiet, {
      url: "https://news.example/articles/2",
      confidence: 0.75,
    });

    const report = await rescoreNewsItemsOnce(scratch.db);

    expect(report).not.toBeNull();
    expect(report?.removed).toBe(1);
    expect(await scratch.db.select().from(newsItems)).toEqual([]);
  });

  it("uses a given marker name apart from the default", async () => {
    await scratch.db
      .insert(oneTimeBackfills)
      .values({ name: NEWS_MATCH_RESCORE_V1 });

    // The default marker is already written, but a different one is not, so this still runs.
    const report = await rescoreNewsItemsOnce(
      scratch.db,
      "news-match-rescore-v2",
    );

    expect(report).not.toBeNull();
    expect(
      await newsMatchRescoreHasRun(scratch.db, "news-match-rescore-v2"),
    ).toBe(true);
  });
});

describe("summariseNewsMatchRescore", () => {
  it("formats the counts without any row content", () => {
    const summary = summariseNewsMatchRescore({
      scanned: 1000,
      rescored: 12,
      removed: 3,
      unchanged: 985,
    });

    expect(summary).toBe(
      "news_items: scanned 1000, rescored 12, removed 3, unchanged 985",
    );
    expect(summary).not.toContain("Ramp");
  });
});
