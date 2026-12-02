// @vitest-environment node
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { archiveExitedCompanies, exitedNames } from "./ingest";
import { assignCompanyIds } from "./company-identity";
import {
  DEFAULT_PAGE_SIZE,
  readDeckPage,
  readKeptProfiles,
  type DeckProfile,
} from "./deck";
import {
  readDiary,
  readEventsForProfile,
  readHostMatchProfiles,
} from "./events";
import {
  persistNewsItems,
  readCatalogueCompaniesForNews,
  readNews,
  readNewsForProfile,
} from "./news";
import { asUser } from "./rls";
import {
  eventAttendances,
  events,
  newsItems,
  profiles,
  swipes,
  userProfiles,
} from "./schema";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";
import { seedSiblings } from "./testing/seed-profiles";

/**
 * What the Archived marker hides, surface by surface, and what it deliberately leaves alone.
 * docs/adr/0031: an Archived Company Profile is hidden from every signed-in read and is not
 * deleted, and a Company that still has a Sibling nobody archived keeps its record.
 *
 * The companion files are `db/archive-migration.test.ts`, which covers the migration that sets
 * the marker over the rows already in the Catalogue, and `db/ingest-role.test.ts`, which covers
 * the grant that lets ingest set it.
 */

const JACK = "11111111-1111-1111-1111-111111111111";
const TODAY = "2026-12-01";

let scratch: ScratchDb;

/** A lone company nothing archived, so a read that answers with nothing cannot pass by luck. */
const seedLive = () =>
  seedSiblings(scratch.db, { name: "Live Co", sources: ["ycombinator"] });

/** A company one Source found and whose only row is Archived: hidden entirely. */
const seedArchivedAlone = () =>
  seedSiblings(scratch.db, {
    name: "Gone Co",
    sources: [{ source: "show-hn", archived: "retired-source" }],
    minute: 10,
  });

/**
 * A company two Sources found, the Archived one newer so it would win every window the Deck and
 * the Watchlist rank with. Returns `[archived, live]`.
 */
const seedPair = () =>
  seedSiblings(scratch.db, {
    name: "Paired Co",
    sources: [
      { source: "ycombinator" },
      { source: "show-hn", archived: "retired-source" },
    ],
    minute: 20,
  }).then(([live, archived]) => [archived!, live!] as const);

const keep = (profileId: string) =>
  scratch.db
    .insert(swipes)
    .values({ userId: JACK, profileId, decision: "keep" });

const dealt = async (): Promise<DeckProfile[]> =>
  (
    await asUser(scratch.db, JACK, (tx) =>
      readDeckPage(tx, { userId: JACK, limit: DEFAULT_PAGE_SIZE }),
    )
  ).profiles;

/** An Event every seeded company attends, so the Diary's attendee list is the thing under test. */
async function eventAttendedBy(attendees: readonly string[]): Promise<string> {
  const [event] = await scratch.db
    .insert(events)
    .values({
      source: "techmeme-events",
      externalId: "summit",
      name: "The Summit",
      startDate: TODAY,
      url: "https://example.com/summit",
      location: "San Francisco, CA",
    })
    .returning({ id: events.id });

  for (const profileId of attendees) {
    await scratch.db
      .insert(eventAttendances)
      .values({ eventId: event!.id, profileId });
  }

  return event!.id;
}

/** One Attribution on `profileId`, above the display threshold. */
const newsFor = (profileId: string, title: string) =>
  persistNewsItems(scratch.db, {
    candidates: [
      {
        profileId,
        title,
        url: `https://news.example/${encodeURIComponent(title)}`,
        description: null,
        publishedAt: new Date("2026-11-01T00:00:00.000Z"),
        sourceName: "The Example Times",
        confidence: 0.9,
      },
    ],
  });

beforeAll(async () => {
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(swipes);
  await scratch.db.delete(userProfiles);
  await scratch.db.delete(eventAttendances);
  await scratch.db.delete(newsItems);
  await scratch.db.delete(events);
  await scratch.db.delete(profiles);
});

describe("the Deck", () => {
  it("does not deal an Archived lone company", async () => {
    const [live] = await seedLive();
    const [archived] = await seedArchivedAlone();

    const ids = (await dealt()).map((profile) => profile.id);

    expect(ids).toEqual([archived, live].includes(archived!) ? [live] : [live]);
    expect(ids).not.toContain(archived);
  });

  /**
   * The Sibling case the predicate's position is for, and the same one docs/adr/0024 and
   * docs/adr/0025 each make for their own clause: the Archived row would have won the
   * `sibling_rank` window, so filtering after it would have taken the whole company out of the
   * Deck instead of dealing it under the Sibling that is not archived.
   */
  it("deals the live Sibling of a company whose other Sibling is Archived", async () => {
    const [archived, live] = await seedPair();

    const ids = (await dealt()).map((profile) => profile.id);

    expect(ids).toEqual([live]);
    expect(ids).not.toContain(archived);
  });
});

describe("the Watchlist", () => {
  it("drops a Keep recorded on an Archived lone company", async () => {
    const [live] = await seedLive();
    const [archived] = await seedArchivedAlone();
    await keep(archived!);
    await keep(live!);

    const kept = await asUser(scratch.db, JACK, (tx) =>
      readKeptProfiles(tx, JACK),
    );

    expect(kept.map((profile) => profile.id)).toEqual([live]);
  });

  /** "The company keeps its record and loses only the retired Source attribution." */
  it("shows a Keep recorded on an Archived Sibling under the live one", async () => {
    const [archived, live] = await seedPair();
    await keep(archived);

    const kept = await asUser(scratch.db, JACK, (tx) =>
      readKeptProfiles(tx, JACK),
    );

    expect(kept.map((profile) => profile.id)).toEqual([live]);
  });

  it("still shows a Keep recorded on the live Sibling under that same row", async () => {
    const [, live] = await seedPair();
    await keep(live);

    const kept = await asUser(scratch.db, JACK, (tx) =>
      readKeptProfiles(tx, JACK),
    );

    expect(kept.map((profile) => profile.id)).toEqual([live]);
  });

  it("names the company once, however many Siblings are archived", async () => {
    const [archived, live] = await seedPair();
    await keep(archived);
    await keep(live);

    const kept = await asUser(scratch.db, JACK, (tx) =>
      readKeptProfiles(tx, JACK),
    );

    expect(kept).toHaveLength(1);
    expect(kept[0]!.id).toBe(live);
  });
});

describe("News", () => {
  it("does not queue an Archived company for new searches", async () => {
    const [live] = await seedLive();
    const [archivedAlone] = await seedArchivedAlone();
    const [archivedSibling, liveSibling] = await seedPair();

    const queued = (await readCatalogueCompaniesForNews(scratch.db)).map(
      (company) => company.id,
    );

    expect(new Set(queued)).toEqual(new Set([live, liveSibling]));
    expect(queued).not.toContain(archivedAlone);
    expect(queued).not.toContain(archivedSibling);
  });

  it("keeps the Attributions already stored and stops showing them", async () => {
    const [archived] = await seedArchivedAlone();
    await newsFor(archived!, "Gone Co raises");
    await keep(archived!);

    const groups = await asUser(scratch.db, JACK, (tx) => readNews(tx, JACK));
    expect(groups).toEqual([]);

    // Nothing was deleted: the Attribution is the same row the matcher scored.
    expect(
      await scratch.db
        .select({ title: newsItems.title })
        .from(newsItems)
        .where(eq(newsItems.profileId, archived!)),
    ).toEqual([{ title: "Gone Co raises" }]);
  });

  it("shows the live Sibling's News under the live Sibling, and not the Archived one's", async () => {
    const [archived, live] = await seedPair();
    await newsFor(live, "The live row's");
    await newsFor(archived, "The archived row's");
    await keep(archived);

    const groups = await asUser(scratch.db, JACK, (tx) => readNews(tx, JACK));

    expect(groups).toHaveLength(1);
    expect(groups[0]!.profile.id).toBe(live);
    expect(groups[0]!.items.map((item) => item.title)).toEqual([
      "The live row's",
    ]);
  });

  it("answers the same group for a card asking by its own id", async () => {
    const [archived, live] = await seedPair();
    await newsFor(live, "The live row's");
    await keep(archived);

    const forLive = await asUser(scratch.db, JACK, (tx) =>
      readNewsForProfile(tx, { userId: JACK, profileId: live }),
    );
    expect(forLive.map((item) => item.title)).toEqual(["The live row's"]);

    const [archivedAlone] = await seedArchivedAlone();
    await newsFor(archivedAlone!, "Gone Co raises");
    await keep(archivedAlone!);

    expect(
      await asUser(scratch.db, JACK, (tx) =>
        readNewsForProfile(tx, { userId: JACK, profileId: archivedAlone! }),
      ),
    ).toEqual([]);
  });
});

describe("the Diary", () => {
  it("does not mark an Event important for an Archived attendee alone", async () => {
    const [archived] = await seedArchivedAlone();
    const event = await eventAttendedBy([archived!]);
    await keep(archived!);

    const diary = await asUser(scratch.db, JACK, (tx) =>
      readDiary(tx, { userId: JACK, today: TODAY }),
    );

    const shown = diary.find((entry) => entry.id === event);
    // The Event itself is still shown: an Event with no known Attendance is shown too, and a
    // Kept company's absence is never a reason one disappears. See docs/adr/0031.
    expect(shown).toBeDefined();
    expect(shown!.important).toBe(false);
    expect(shown!.keptCompanies).toEqual([]);
  });

  it("marks it important for the live Sibling, and does not name the Archived one", async () => {
    const [archived, live] = await seedPair();
    const event = await eventAttendedBy([archived, live]);
    await keep(archived);

    const diary = await asUser(scratch.db, JACK, (tx) =>
      readDiary(tx, { userId: JACK, today: TODAY }),
    );

    const shown = diary.find((entry) => entry.id === event);
    expect(shown!.important).toBe(true);
    // One name, from the Sibling nobody archived. Both rows carry the one company name here, so
    // what this asserts is that the Archived row contributed no second entry.
    expect(shown!.keptCompanies).toEqual(["Paired Co"]);
  });

  it("answers with no Events for an Archived Company Profile's own card", async () => {
    const [archived] = await seedArchivedAlone();
    await eventAttendedBy([archived!]);

    expect(
      await asUser(scratch.db, JACK, (tx) =>
        readEventsForProfile(tx, { profileId: archived!, today: TODAY }),
      ),
    ).toEqual([]);
  });

  it("does not offer an Archived company to the Event host matcher", async () => {
    const [live] = await seedLive();
    await seedArchivedAlone();
    const [, liveSibling] = await seedPair();

    const matchable = await readHostMatchProfiles(scratch.db);

    expect(matchable.map((row) => row.name).sort()).toEqual([
      "Live Co",
      "Paired Co",
    ]);
    expect([live, liveSibling]).toHaveLength(2);
  });
});

describe("archiveExitedCompanies", () => {
  /** The rejection shape a parser hands back when its Source states an exit. */
  const exitRejection = (name: string) => ({
    field: "status",
    reason: `"${name}" states status "Acquired", not Active`,
    raw: null,
    exited: name,
  });

  it("takes the names off the rejections that state an exit, and no others", () => {
    expect(
      exitedNames([
        exitRejection("Paired Co"),
        { field: "website", reason: "Invalid URL", raw: null },
      ]),
    ).toEqual(["Paired Co"]);
  });

  it("archives an already-stored company, every Sibling of it, stating the reason", async () => {
    const [live, other] = await seedSiblings(scratch.db, {
      name: "Exited Co",
      sources: ["ycombinator", "pear"],
    });

    const report = await archiveExitedCompanies(scratch.db, {
      source: "ycombinator",
      names: exitedNames([exitRejection("Exited Co")]),
    });

    expect(report).toEqual({ companies: 1, profiles: 2 });

    const rows = await scratch.db
      .select({
        id: profiles.id,
        reason: profiles.archivedReason,
      })
      .from(profiles);
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: live, reason: "source-stated-exit" },
        { id: other, reason: "source-stated-exit" },
      ]),
    );
  });

  it("matches the name however the Source cased or spaced it", async () => {
    const [live] = await seedSiblings(scratch.db, {
      name: "Exited Co",
      sources: ["ycombinator"],
    });

    const report = await archiveExitedCompanies(scratch.db, {
      source: "ycombinator",
      names: ["  exited   CO "],
    });

    expect(report).toEqual({ companies: 1, profiles: 1 });
    expect(
      await scratch.db
        .select({ reason: profiles.archivedReason })
        .from(profiles)
        .where(eq(profiles.id, live!)),
    ).toEqual([{ reason: "source-stated-exit" }]);
  });

  it("inserts nothing for a brand-new exited company, and archives nothing", async () => {
    const [live] = await seedLive();

    const report = await archiveExitedCompanies(scratch.db, {
      source: "ycombinator",
      names: ["Never Heard Of It"],
    });

    expect(report).toEqual({ companies: 0, profiles: 0 });
    expect(await scratch.db.select({ id: profiles.id }).from(profiles)).toEqual(
      [{ id: live }],
    );
  });

  it("archives nothing when no rejection states an exit", async () => {
    const [live] = await seedLive();

    const report = await archiveExitedCompanies(scratch.db, {
      source: "ycombinator",
      names: exitedNames([
        { field: "website", reason: "Invalid URL", raw: null },
      ]),
    });

    expect(report).toEqual({ companies: 0, profiles: 0 });
    expect(
      await scratch.db
        .select({ reason: profiles.archivedReason })
        .from(profiles)
        .where(eq(profiles.id, live!)),
    ).toEqual([{ reason: null }]);
  });

  it("only matches a company under the Source that stated the exit", async () => {
    const [pear] = await seedSiblings(scratch.db, {
      name: "Only Pear",
      sources: ["pear"],
    });

    expect(
      await archiveExitedCompanies(scratch.db, {
        source: "ycombinator",
        names: ["Only Pear"],
      }),
    ).toEqual({ companies: 0, profiles: 0 });

    expect(
      await scratch.db
        .select({ reason: profiles.archivedReason })
        .from(profiles)
        .where(eq(profiles.id, pear!)),
    ).toEqual([{ reason: null }]);
  });

  /**
   * A row the migration archived as `retired-source` keeps that reason: `notArchived` guards the
   * update, so this is never a correction of a decision already recorded. Its live Sibling gains
   * `source-stated-exit`, which is the decision this run made.
   */
  it("leaves an already-archived Sibling's own reason alone", async () => {
    const [archived, live] = await seedPair();

    const report = await archiveExitedCompanies(scratch.db, {
      source: "ycombinator",
      names: ["Paired Co"],
    });

    expect(report).toEqual({ companies: 1, profiles: 1 });
    expect(
      await scratch.db
        .select({ id: profiles.id, reason: profiles.archivedReason })
        .from(profiles),
    ).toEqual(
      expect.arrayContaining([
        { id: archived, reason: "retired-source" },
        { id: live, reason: "source-stated-exit" },
      ]),
    );
  });

  it("is a no-op run again, and hides the company from the Deck", async () => {
    await seedLive();
    await seedSiblings(scratch.db, { name: "Exited Co", sources: ["pear"] });
    await assignCompanyIds(scratch.db);

    const first = await archiveExitedCompanies(scratch.db, {
      source: "pear",
      names: ["Exited Co"],
    });
    const second = await archiveExitedCompanies(scratch.db, {
      source: "pear",
      names: ["Exited Co"],
    });

    expect(first).toEqual({ companies: 1, profiles: 1 });
    expect(second).toEqual({ companies: 1, profiles: 0 });
    expect((await dealt()).map((profile) => profile.name)).toEqual(["Live Co"]);
  });

  it("deletes nothing: a Keep on the company it archived is still there", async () => {
    const [live] = await seedSiblings(scratch.db, {
      name: "Exited Co",
      sources: ["ycombinator"],
    });
    await keep(live!);

    await archiveExitedCompanies(scratch.db, {
      source: "ycombinator",
      names: ["Exited Co"],
    });

    expect(
      await scratch.db
        .select({ decision: swipes.decision })
        .from(swipes)
        .where(and(eq(swipes.userId, JACK), eq(swipes.profileId, live!))),
    ).toEqual([{ decision: "keep" }]);
  });
});
