// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  COVERAGE_PERSONAS,
  type CoveragePersona,
} from "../lib/coverage/personas";
import {
  COVERAGE_EVENT_WEEKS,
  TOP_COHORT_SIZE,
  coverageReportSchema,
  formatCoverageMarkdown,
} from "../lib/coverage/report";
import { INGEST_ROLE } from "../lib/ingest/env";
import { readOnly } from "../lib/ingest/measure-profile-duplicates";
import { BAY_AREA } from "../lib/location/bay-area";
import { NEWS_DISPLAY_THRESHOLD } from "../lib/news/match";
import type { ArchivedReason } from "./archived";
import {
  addDays,
  coverageClock,
  readCatalogueHealth,
  readCoverageReport,
  readEventsPerWeek,
  readPersonaDeck,
  summarisePersona,
  type CoverageDeckRow,
} from "./coverage";
import type { Database } from "./connection";
import {
  DEFAULT_PAGE_SIZE,
  decodeCursor,
  readDeckPage,
  type DeckCursor,
} from "./deck";
import { readDiary } from "./events";
import {
  SECTOR_VALUES,
  STAGE_VALUES,
  type Founder,
  type Sector,
  type Stage,
} from "./profile-input";
import type { ProfileProvenance } from "./provenance";
import {
  eventAttendances,
  events,
  newsItems,
  profiles,
  swipes,
  userProfiles,
} from "./schema";
import { assignCompanyIds } from "./company-identity";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";
import { writeUserProfile } from "./user-profile";

/**
 * The coverage report, against a real Postgres.
 *
 * Two of these tests are the ones that matter most, and both are parity tests: the report
 * re-implements the Deck's one-card-per-company window and the Diary's filters on top of
 * predicates those modules export, and nothing but a comparison against `readDeckPage` and
 * `readDiary` themselves can say that the re-implementation still agrees with them. A report
 * that measured a Deck the app does not deal would be worse than no report.
 *
 * The rest hold each measure to a number written out by hand, and the last two hold the report
 * to its two promises: that it runs as `rolodeck_ingest` — which is the proof it reads nothing a
 * User owns, since that role cannot reach `swipes`, `user_profiles` or `auth.users` at all — and
 * that no company's name, website or Founder reaches either output.
 */

const JACK = "11111111-1111-1111-1111-111111111111";

/** Noon in the Diary's time zone, so `diaryToday` cannot be read as the UTC day by luck. */
const NOW = new Date("2026-06-15T19:00:00.000Z");
const CLOCK = coverageClock(NOW);
const TODAY = CLOCK.today;
const DAY = 24 * 60 * 60 * 1000;

let scratch: ScratchDb;

type CompanySpec = {
  readonly name: string;
  readonly source?: string;
  readonly sector?: Sector;
  readonly stage?: Stage;
  readonly website?: string | null;
  readonly location?: string | null;
  readonly founders?: Founder[] | null;
  /** Minutes after the fixed epoch below, which is what decides which Sibling is dealt. */
  readonly minute?: number;
  /** Archived, and why. Null — the default — is a Company Profile the app still shows. */
  readonly archived?: ArchivedReason | null;
};

const EPOCH = Date.UTC(2026, 0, 1, 9, 0, 0);

/** Valid provenance for exactly the fields this Company Profile states. */
function provenanceFor(spec: CompanySpec): ProfileProvenance {
  return {
    name: "scraped",
    description: "scraped",
    sector: "enriched",
    stage: "enriched",
    website: spec.website == null ? null : "scraped",
    location: spec.location == null ? null : "scraped",
    founders: spec.founders == null ? null : "enriched",
    links: null,
  };
}

/**
 * One Company Profile in the Catalogue, written as the superuser: a test arranging its fixtures
 * is not the thing under test. Returns its id.
 */
async function company(spec: CompanySpec): Promise<string> {
  const [row] = await scratch.db
    .insert(profiles)
    .values({
      source: spec.source ?? "yc",
      name: spec.name,
      description: `${spec.name}, seeded for the coverage report.`,
      sector: spec.sector ?? "developer-tools",
      stage: spec.stage ?? "seed",
      website: spec.website ?? null,
      location: spec.location ?? null,
      founders: spec.founders ?? null,
      provenance: provenanceFor(spec),
      createdAt: new Date(EPOCH + (spec.minute ?? 0) * 60_000),
      archivedAt: spec.archived == null ? null : new Date(EPOCH),
      archivedReason: spec.archived ?? null,
    })
    .returning({ id: profiles.id });

  // Written straight to the table, so the identity rules have to run before these rows are
  // Siblings of anything: that is what `company_id` means since docs/adr/0028, and it is what
  // `persistProfiles` does after every write in the app.
  await assignCompanyIds(scratch.db);

  return row!.id;
}

/** An Event, and the Company Profiles a Source states attend it. Returns its id. */
async function event({
  name,
  startDate,
  startTime = null,
  endDate = null,
  location = null,
  attendees = [],
  source = "techmeme-events",
  url = `https://events.example/${encodeURIComponent(name)}`,
  externalId = `${source}:${url}`,
}: {
  name: string;
  startDate: string;
  startTime?: string | null;
  endDate?: string | null;
  location?: string | null;
  attendees?: readonly string[];
  source?: string;
  /** The page the Source listed. Stated where a fixture needs two Listings of one Event. */
  url?: string;
  externalId?: string;
}): Promise<string> {
  const [row] = await scratch.db
    .insert(events)
    .values({
      source,
      externalId,
      name,
      startDate,
      startTime,
      endDate,
      location,
      url,
    })
    .returning({ id: events.id });

  const eventId = row!.id;

  if (attendees.length > 0) {
    await scratch.db
      .insert(eventAttendances)
      .values(attendees.map((profileId) => ({ eventId, profileId })));
  }

  return eventId;
}

/** One Attribution: an article about `profileId`, at `confidence`, published `publishedAt`. */
async function newsItem({
  profileId,
  slug,
  confidence,
  publishedAt,
}: {
  profileId: string;
  slug: string;
  confidence: number;
  publishedAt: Date;
}): Promise<void> {
  await scratch.db.insert(newsItems).values({
    profileId,
    title: `An article, ${slug}`,
    url: `https://news.example/${slug}`,
    publishedAt,
    sourceName: "Techmeme",
    confidence,
  });
}

/** Every Company Profile `readDeckPage` deals this reader, paged to the end, in Deck order. */
async function wholeDeck(db: Database, userId: string): Promise<string[]> {
  const dealt: string[] = [];
  let cursor: DeckCursor | undefined = undefined;

  // A page at a time, as a client would, so the cursor itself is exercised rather than bypassed.
  for (let page = 0; page < 100; page += 1) {
    const result = await readDeckPage(db, {
      userId,
      limit: DEFAULT_PAGE_SIZE,
      cursor,
    });

    dealt.push(...result.profiles.map((profile) => profile.id));

    if (result.nextCursor === null) {
      return dealt;
    }

    const next = decodeCursor(result.nextCursor);

    if (next === null) {
      throw new Error("the Deck issued a cursor it will not read back");
    }

    cursor = next;
  }

  throw new Error(
    "the Deck never ran out, so this fixture is bigger than expected",
  );
}

const byId = (rows: readonly CoverageDeckRow[]) =>
  new Map(rows.map((row) => [row.id, row]));

beforeAll(async () => {
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(eventAttendances);
  await scratch.db.delete(events);
  await scratch.db.delete(newsItems);
  await scratch.db.delete(swipes);
  await scratch.db.delete(userProfiles);
  await scratch.db.delete(profiles);
});

/**
 * A persona the four shipped ones deliberately are not: one that excludes a Sector. No shipped
 * persona does, for the reason `COVERAGE_PERSONAS` explains, but the report's Deck still has to
 * honour an exclusion the way `readDeckPage` does — so the parity test below measures one.
 */
const EXCLUDING_PERSONA: CoveragePersona = {
  id: "excludes-security",
  description:
    "A persona that excludes a Sector, so the parity test measures an exclusion.",
  userProfile: {
    sectors: ["ai-ml"],
    stages: ["seed"],
    area: BAY_AREA,
    excluded_sectors: ["security"],
  },
};

describe("the Deck the report measures", () => {
  /**
   * Which cycling index gets a known non-Bay-Area location: four of the 60, few enough that
   * every persona's Deck (all four state `area: "Bay Area"`, per `COVERAGE_PERSONAS`) stays
   * comfortably longer than `TOP_COHORT_SIZE` once docs/adr/0034's filter removes them, chosen
   * (`% 15`) so none falls on a cycling Sector-6 ("security") index — 6, 18, 30, 42, 54 — which
   * would otherwise make the sector- and area-exclusion counts below double-count a row.
   */
  const AUSTIN_INDEX_MODULUS = 15;
  const AUSTIN_INDEX_REMAINDER = 7;

  /**
   * Enough Company Profiles that `top50` is a real prefix of a longer Deck rather than the whole
   * of it, cycling through every Sector and Stage so scores differ and tie, with three Sibling
   * groups, Company Profiles in the Sector `EXCLUDING_PERSONA` excludes, and a few in a known
   * non-Bay-Area city for docs/adr/0034's filter to measure.
   */
  beforeEach(async () => {
    for (let index = 0; index < 60; index += 1) {
      await company({
        name: `Startup ${index}`,
        sector: SECTOR_VALUES[index % SECTOR_VALUES.length]!,
        stage: STAGE_VALUES[index % STAGE_VALUES.length]!,
        location:
          index % AUSTIN_INDEX_MODULUS === AUSTIN_INDEX_REMAINDER
            ? "Austin, TX"
            : index % 2 === 0
              ? "San Francisco, CA"
              : null,
        minute: index,
      });
    }

    // Three companies two Sources each found. `(source, name_key)` is unique, so these are
    // Siblings and the Deck deals one card each, whichever Source is newer.
    for (const [index, name] of ["Twinned", "Tripled", "Doubled"].entries()) {
      await company({ name, source: "sec-form-d", minute: 100 + index * 2 });
      await company({ name, source: "yc", minute: 101 + index * 2 });
    }

    await company({ name: "Padlock", sector: "security", minute: 200 });
    await company({ name: "Deadbolt", sector: "security", minute: 201 });
  });

  it.each(
    [...COVERAGE_PERSONAS, EXCLUDING_PERSONA].map(
      (persona) => [persona.id, persona] as const,
    ),
  )(
    "counts %s's Deck as exactly the set the app deals, and its top50 as the first 50 cards",
    async (_id, persona) => {
      await writeUserProfile(scratch.db, JACK, persona.userProfile);

      /**
       * The shapes docs/adr/0025 and docs/adr/0031 turn on, seeded here rather than in the
       * `beforeEach` above so the two counted assertions below it keep their own numbers: two
       * lone Retired Source rows, which neither Deck deals; a Sibling pair whose `show-hn` row
       * would win the window, which both Decks have to deal under `ycombinator`; an Archived
       * lone company, which neither Deck deals; and a Sibling pair whose Archived row would have
       * won the window, which both Decks have to deal under the Sibling that is not archived.
       * Parity is the assertion that matters — a predicate applied at a different point in one
       * of the two queries shows up here as a set that does not match.
       */
      const loneShowHn = await company({
        name: "Lone Show HN",
        source: "show-hn",
        minute: 300,
      });
      const loneFormD = await company({
        name: "Lone Form D",
        source: "sec-form-d",
        minute: 301,
      });
      const pairYc = await company({
        name: "Paired",
        source: "ycombinator",
        minute: 302,
      });
      // Newer than its Sibling, and in every persona's Sectors and Stages, so it wins the
      // window on score as well as on age.
      const pairShowHn = await company({
        name: "Paired",
        source: "show-hn",
        sector: "ai-ml",
        stage: "seed",
        location: "San Francisco, CA",
        minute: 303,
      });

      const loneArchived = await company({
        name: "Lone Archived",
        source: "ycombinator",
        minute: 304,
        archived: "source-stated-exit",
      });
      const archivedPairLive = await company({
        name: "Archived Pair",
        source: "ycombinator",
        minute: 305,
      });
      // Newer than its Sibling and in every persona's Sectors and Stages, so it would win the
      // window: the Archived clause has to sit before the window in both queries, or this
      // company drops out of one of the two Decks altogether.
      const archivedPairHidden = await company({
        name: "Archived Pair",
        source: "pear",
        sector: "ai-ml",
        stage: "seed",
        location: "San Francisco, CA",
        minute: 306,
        archived: "source-stated-exit",
      });

      const dealt = await wholeDeck(scratch.db, JACK);
      const measured = await readPersonaDeck(scratch.db, persona, CLOCK);
      const measuredIds = measured.map((row) => row.id);

      for (const ids of [dealt, measuredIds]) {
        expect(ids).toContain(pairYc);
        expect(ids).toContain(archivedPairLive);

        for (const hidden of [
          loneShowHn,
          loneFormD,
          pairShowHn,
          loneArchived,
          archivedPairHidden,
        ]) {
          expect(ids).not.toContain(hidden);
        }
      }

      expect(measured).not.toHaveLength(0);
      expect(dealt.length).toBeGreaterThan(TOP_COHORT_SIZE);
      expect(new Set(measuredIds)).toEqual(new Set(dealt));
      expect(measuredIds.slice(0, TOP_COHORT_SIZE)).toEqual(
        dealt.slice(0, TOP_COHORT_SIZE),
      );

      const summary = summarisePersona(persona, measured);
      expect(summary.deck.count).toBe(dealt.length);
      expect(summary.top50.count).toBe(TOP_COHORT_SIZE);
    },
  );

  it("deals one card per company however many Sources found it", async () => {
    await writeUserProfile(scratch.db, JACK, COVERAGE_PERSONAS[0]!.userProfile);

    // 60 singletons, three Sibling groups and two security companies: 65 companies, 68 rows,
    // less the four known non-Bay-Area ("Austin, TX") singletons docs/adr/0034's filter leaves
    // out of this persona's Bay Area Deck. See `AUSTIN_INDEX_MODULUS` above.
    expect(
      await readPersonaDeck(scratch.db, COVERAGE_PERSONAS[0]!, CLOCK),
    ).toHaveLength(61);
  });

  it("leaves out a Company Profile in a Sector the persona excludes", async () => {
    await writeUserProfile(scratch.db, JACK, EXCLUDING_PERSONA.userProfile);

    const measured = await readPersonaDeck(
      scratch.db,
      EXCLUDING_PERSONA,
      CLOCK,
    );

    // 65 companies, less the two `security` ones above, the five the 60 cycling Company
    // Profiles contribute, and the four known non-Bay-Area singletons docs/adr/0034's filter
    // also leaves out — none of which are also one of the five `security` ones, by
    // construction. See `AUSTIN_INDEX_MODULUS` above.
    expect(measured).toHaveLength(54);

    const excluded = await scratch.db
      .select({ id: profiles.id })
      .from(profiles)
      .where(eq(profiles.sector, "security"));
    expect(excluded).not.toHaveLength(0);
    for (const row of excluded) {
      expect(measured.some((measuredRow) => measuredRow.id === row.id)).toBe(
        false,
      );
    }
  });
});

describe("the measures", () => {
  const PERSONA = COVERAGE_PERSONAS.find(
    (persona) => persona.id === "devtools-infra",
  )!;

  let ids: Record<string, string>;

  beforeEach(async () => {
    ids = {
      // States everything itself, in the Bay Area.
      alpha: await company({
        name: "Alpha Tools",
        sector: "developer-tools",
        stage: "seed",
        website: "https://alpha.example",
        location: "San Francisco, CA",
        founders: [{ name: "Ada Alpha" }],
        minute: 1,
      }),
      // A location, but not one the product claims — so PERSONA's stated `area: "Bay Area"`
      // leaves it out of the Deck entirely (docs/adr/0034), not merely scored `false`.
      beta: await company({
        name: "Beta Data",
        sector: "data-infrastructure",
        stage: "series-a",
        location: "Austin, TX",
        minute: 2,
      }),
      // Says nothing a reader can act on: `other`, `not-stated`, and no fields at all.
      delta: await company({
        name: "Delta Health",
        sector: "other",
        stage: "not-stated",
        minute: 3,
      }),
      epsilon: await company({ name: "Epsilon News", minute: 4 }),
      zeta: await company({ name: "Zeta Stale", minute: 5 }),
      eta: await company({ name: "Eta Quiet", minute: 6 }),
      theta: await company({ name: "Theta Event", minute: 7 }),
      // In the Deck but outside the persona's Sectors, so outside its `matching` cohort.
      iota: await company({ name: "Iota Past", sector: "security", minute: 8 }),
    };

    // One company two Sources found, where the Sibling that is *not* dealt is the one that
    // states the fields. The dealt card fills from it, and so does the report. The dealt one
    // wins on score — it is the Sibling in the persona's Sector and Stage — rather than on age,
    // because a stated location of its own would rank the filling Sibling above it.
    ids.gammaFilling = await company({
      name: "Gamma Split",
      source: "sec-form-d",
      sector: "other",
      stage: "not-stated",
      website: "https://gamma.example",
      location: "Oakland, CA",
      founders: [{ name: "Bo Gamma" }],
      minute: 10,
    });
    ids.gamma = await company({
      name: "Gamma Split",
      source: "yc",
      sector: "developer-tools",
      stage: "seed",
      minute: 11,
    });

    // The same again for News and an Attendance, which the report reads through `name_key`.
    ids.kappaSibling = await company({
      name: "Kappa Shared",
      source: "sec-form-d",
      minute: 12,
    });
    ids.kappa = await company({
      name: "Kappa Shared",
      source: "yc",
      minute: 13,
    });

    await newsItem({
      profileId: ids.epsilon!,
      slug: "epsilon-recent",
      confidence: 0.9,
      publishedAt: new Date(NOW.getTime() - 10 * DAY),
    });
    await newsItem({
      profileId: ids.zeta!,
      slug: "zeta-stale",
      confidence: 0.9,
      publishedAt: new Date(NOW.getTime() - 120 * DAY),
    });
    await newsItem({
      profileId: ids.eta!,
      slug: "eta-unsure",
      confidence: NEWS_DISPLAY_THRESHOLD - 0.1,
      publishedAt: new Date(NOW.getTime() - 10 * DAY),
    });
    await newsItem({
      profileId: ids.kappaSibling!,
      slug: "kappa-recent",
      confidence: NEWS_DISPLAY_THRESHOLD,
      publishedAt: new Date(NOW.getTime() - 10 * DAY),
    });

    await event({
      name: "A conference Theta attends",
      startDate: addDays(TODAY, 3),
      attendees: [ids.theta!],
    });
    await event({
      name: "A conference Iota attended",
      startDate: addDays(TODAY, -9),
      endDate: addDays(TODAY, -5),
      attendees: [ids.iota!],
    });
    await event({
      name: "A conference Kappa attends",
      startDate: addDays(TODAY, 5),
      attendees: [ids.kappaSibling!],
    });
  });

  it("reads each measure off the dealt card, Siblings filling what its own row leaves blank", async () => {
    const rows = byId(await readPersonaDeck(scratch.db, PERSONA, CLOCK));

    expect(rows.get(ids.alpha!)).toEqual({
      id: ids.alpha,
      matching: true,
      website: true,
      location: true,
      founders: true,
      bay_area_location: true,
      sector_known: true,
      stage_known: true,
      recent_news: false,
      upcoming_event: false,
    });

    // A known non-Bay-Area location, under a persona stating Bay Area: left out of the Deck
    // entirely, not dealt with `bay_area_location: false`. See docs/adr/0034.
    expect(rows.has(ids.beta!)).toBe(false);

    expect(rows.get(ids.delta!)).toMatchObject({
      sector_known: false,
      stage_known: false,
      matching: false,
      website: false,
      location: false,
      // No location at all, which is not a known miss: still dealt, reading `false` here rather
      // than being left out the way `ids.beta` is. See docs/adr/0034.
      bay_area_location: false,
      founders: false,
    });

    // The dealt Sibling states nothing; every field is the other Source's.
    expect(rows.has(ids.gammaFilling!)).toBe(false);
    expect(rows.get(ids.gamma!)).toMatchObject({
      website: true,
      location: true,
      founders: true,
      bay_area_location: true,
    });
  });

  it("counts News only when it is recent enough and sure enough, and reads a Sibling's", async () => {
    const rows = byId(await readPersonaDeck(scratch.db, PERSONA, CLOCK));

    expect(rows.get(ids.epsilon!)?.recent_news).toBe(true);
    expect(rows.get(ids.zeta!)?.recent_news).toBe(false);
    expect(rows.get(ids.eta!)?.recent_news).toBe(false);
    // The Attribution is on the Sibling that was not dealt.
    expect(rows.has(ids.kappaSibling!)).toBe(false);
    expect(rows.get(ids.kappa!)?.recent_news).toBe(true);
  });

  it("counts an Event only while it is still to come, and reads a Sibling's Attendance", async () => {
    const rows = byId(await readPersonaDeck(scratch.db, PERSONA, CLOCK));

    expect(rows.get(ids.theta!)?.upcoming_event).toBe(true);
    expect(rows.get(ids.iota!)?.upcoming_event).toBe(false);
    expect(rows.get(ids.kappa!)?.upcoming_event).toBe(true);
    expect(rows.get(ids.alpha!)?.upcoming_event).toBe(false);
  });

  it("counts the three cohorts, each against its own denominator", async () => {
    const summary = summarisePersona(
      PERSONA,
      await readPersonaDeck(scratch.db, PERSONA, CLOCK),
    );

    // Ten companies seeded, twelve rows, less Beta — its stated Austin, TX is a known
    // non-Bay-Area location, which PERSONA's `area: "Bay Area"` now leaves out of the Deck
    // entirely (docs/adr/0034) — so nine. Gamma and Kappa are Siblings.
    expect(summary.deck.count).toBe(9);
    // Every one but Delta (`other`, `not-stated`) and Iota (`security`); Beta, which would also
    // have matched, is not in this denominator at all.
    expect(summary.matching.count).toBe(7);
    // Fewer than fifty companies, so `top50` is the whole Deck.
    expect(summary.top50.count).toBe(9);

    expect(summary.deck.measures.website).toEqual({
      count: 2,
      percentage: 22.2,
    });
    expect(summary.deck.measures.location).toEqual({
      count: 2,
      percentage: 22.2,
    });
    expect(summary.deck.measures.bay_area_location).toEqual({
      count: 2,
      percentage: 22.2,
    });
    expect(summary.deck.measures.founders).toEqual({
      count: 2,
      percentage: 22.2,
    });
    // Every one but Delta, which is `other` and `not-stated`.
    expect(summary.deck.measures.sector_known).toEqual({
      count: 8,
      percentage: 88.9,
    });
    expect(summary.deck.measures.stage_known).toEqual({
      count: 8,
      percentage: 88.9,
    });
    expect(summary.deck.measures.recent_news).toEqual({
      count: 2,
      percentage: 22.2,
    });
    expect(summary.deck.measures.upcoming_event).toEqual({
      count: 2,
      percentage: 22.2,
    });

    // Both of the companies with a website are in the matching cohort, so the same two
    // companies are a larger share of the smaller denominator.
    expect(summary.matching.measures.website).toEqual({
      count: 2,
      percentage: 28.6,
    });
  });

  it("reports null percentages, never NaN, for a cohort with nothing in it", async () => {
    await scratch.db.delete(newsItems);
    await scratch.db.delete(eventAttendances);
    await scratch.db.delete(profiles);

    const summary = summarisePersona(
      PERSONA,
      await readPersonaDeck(scratch.db, PERSONA, CLOCK),
    );

    expect(summary.deck.count).toBe(0);
    expect(summary.deck.measures.website).toEqual({
      count: 0,
      percentage: null,
    });
    expect(summary.top50.measures.recent_news.percentage).toBeNull();
  });
});

describe("the Bay Area Events per week", () => {
  let diaryIds: Record<string, string>;

  beforeEach(async () => {
    diaryIds = {
      today: await event({
        name: "Something today",
        startDate: TODAY,
        location: "San Francisco, CA",
      }),
      soon: await event({
        name: "Something soon, venue unstated",
        startDate: addDays(TODAY, 3),
      }),
      online: await event({
        name: "Something online",
        startDate: addDays(TODAY, 8),
        location: "Online",
      }),
      elsewhere: await event({
        name: "Something in Texas",
        startDate: addDays(TODAY, 9),
        location: "Austin, TX",
      }),
      earnings: await event({
        name: "Earnings: AAPL, MSFT",
        startDate: addDays(TODAY, 15),
      }),
      fortnight: await event({
        name: "Something at Moscone",
        startDate: addDays(TODAY, 15),
        location: "Moscone Center, San Francisco, CA",
      }),
      far: await event({
        name: "Something next month",
        startDate: addDays(TODAY, 30),
        location: "Oakland, CA",
      }),
      over: await event({
        name: "Something already over",
        startDate: addDays(TODAY, -10),
        endDate: addDays(TODAY, -9),
        location: "Berkeley, CA",
      }),
    };
  });

  it("counts the Events starting in each of the four weeks, and those with a Bay Area venue", async () => {
    expect(await readEventsPerWeek(scratch.db, CLOCK)).toEqual([
      {
        week: 0,
        start: TODAY,
        end: addDays(TODAY, 7),
        events: 2,
        bayAreaLocation: 1,
      },
      {
        week: 1,
        start: addDays(TODAY, 7),
        end: addDays(TODAY, 14),
        events: 1,
        bayAreaLocation: 0,
      },
      {
        week: 2,
        start: addDays(TODAY, 14),
        end: addDays(TODAY, 21),
        events: 1,
        bayAreaLocation: 1,
      },
      {
        week: 3,
        start: addDays(TODAY, 21),
        end: addDays(TODAY, 28),
        events: 0,
        bayAreaLocation: 0,
      },
    ]);
  });

  /**
   * docs/adr/0033: a cross-listed Event inflated these weeks, which is the number this report
   * exists to be trusted about. Counted after the same collapse the Diary applies, so three
   * Listings of one evening are one Event in its week — and `readDiary` below agrees.
   */
  it("counts an Event three Sources listed once, in the week it starts", async () => {
    const listed = {
      name: "How to train LLMs to beat frontier models",
      startDate: addDays(TODAY, 1),
      startTime: "18:00",
      location: "San Francisco, CA",
    };

    await event({
      ...listed,
      source: "luma-bond-ai-sf",
      url: "https://luma.example/skwlv4im",
    });
    await event({
      ...listed,
      source: "cerebral-valley-sf",
      url: "https://luma.example/skwlv4im?utm_source=cerebralvalley",
    });
    await event({
      ...listed,
      source: "luma-ai-events-sf",
      url: "https://builder.example/connect/event/f75e5fdf",
    });

    const weeks = await readEventsPerWeek(scratch.db, CLOCK);

    // Week 0 held two Events before this; the three Listings add one, not three.
    expect(weeks[0]).toMatchObject({ events: 3, bayAreaLocation: 2 });
  });

  it("is the Diary's own next four weeks, for a reader in the Bay Area with no Keeps", async () => {
    await writeUserProfile(scratch.db, JACK, {
      sectors: [],
      stages: [],
      area: BAY_AREA,
      excluded_sectors: [],
    });

    const diary = await readDiary(scratch.db, { userId: JACK, today: TODAY });
    const withinFourWeeks = diary.filter(
      (entry) => entry.startDate < addDays(TODAY, COVERAGE_EVENT_WEEKS * 7),
    );

    const weeks = await readEventsPerWeek(scratch.db, CLOCK);
    const counted = weeks.reduce((sum, week) => sum + week.events, 0);

    expect(counted).toBe(withinFourWeeks.length);
    expect(new Set(withinFourWeeks.map((entry) => entry.id))).toEqual(
      new Set([
        diaryIds.today,
        diaryIds.soon,
        diaryIds.online,
        diaryIds.fortnight,
      ]),
    );
  });

  /**
   * The one place the weeks and the Diary deliberately disagree, written down rather than left
   * to be discovered: the weeks tile `[today, today + 28)` by `start_date`, and an Event that
   * began before today and has not ended is in the Diary and in no week. `docs/coverage.md`
   * says so too.
   */
  it("does not count an Event already under way, which the Diary still shows", async () => {
    await writeUserProfile(scratch.db, JACK, {
      sectors: [],
      stages: [],
      area: BAY_AREA,
      excluded_sectors: [],
    });

    const underWay = await event({
      name: "A conference already under way",
      startDate: addDays(TODAY, -1),
      endDate: addDays(TODAY, 2),
      location: "San Jose, CA",
    });

    const diary = await readDiary(scratch.db, { userId: JACK, today: TODAY });
    expect(diary.map((entry) => entry.id)).toContain(underWay);

    const weeks = await readEventsPerWeek(scratch.db, CLOCK);
    expect(weeks[0]?.events).toBe(2);
  });
});

describe("Catalogue health", () => {
  beforeEach(async () => {
    await company({ name: "One", website: "https://one.example", minute: 1 });
    // Two hosts that are the same host: the scheme, the path and a leading `www.` are not it.
    await company({
      name: "Two",
      website: "https://WWW.Shared.Example/about",
      minute: 2,
    });
    await company({
      name: "Three",
      source: "sec-form-d",
      website: "http://shared.example",
      minute: 3,
    });
    // One company, two Sources: a Sibling group, which is collapsed on read.
    await company({ name: "Four", source: "yc", minute: 4 });
    await company({ name: "Four", source: "sec-form-d", minute: 5 });
    await company({ name: "Five", stage: "growth", minute: 6 });
    // Siblings sharing a website: one `name_key`, so not a shared-website group.
    await company({
      name: "Seven",
      source: "yc",
      website: "https://seven.example",
      minute: 7,
    });
    await company({
      name: "Seven",
      source: "sec-form-d",
      website: "https://seven.example",
      minute: 8,
    });
    // An Archived lone row: the company itself is hidden. See docs/adr/0031.
    await company({
      name: "Eight",
      source: "show-hn",
      minute: 9,
      archived: "retired-source",
    });
    // And an Archived row of a company a live Source also found, which keeps its record: this
    // raises `archived` and not `archivedCompanies`.
    await company({
      name: "Nine",
      source: "yc",
      minute: 10,
      archived: "source-stated-exit",
    });
    await company({ name: "Nine", source: "pear", minute: 11 });

    // One Event, three Listings: two Sources stating the same page under different tracking
    // parameters, and a third stating another page for the same title, minute and venue. The
    // kind of duplicate docs/adr/0033 collapses on read.
    await event({
      name: "How to train LLMs to beat frontier models",
      startDate: addDays(TODAY, 1),
      startTime: "18:00",
      location: "San Francisco, CA",
      source: "luma-bond-ai-sf",
      url: "https://luma.example/skwlv4im",
    });
    await event({
      name: "How to train LLMs to beat frontier models",
      startDate: addDays(TODAY, 1),
      startTime: "18:00",
      location: "San Francisco, CA",
      source: "cerebral-valley-sf",
      url: "https://luma.example/skwlv4im?utm_source=cerebralvalley",
    });
    await event({
      name: "How to train LLMs to beat frontier models",
      startDate: addDays(TODAY, 1),
      startTime: "18:00",
      location: "San Francisco, CA",
      source: "cerebral-valley-sf",
      url: "https://builder.example/connect/event/f75e5fdf",
    });
    // An Event of its own, which is not a group.
    await event({
      name: "A Bay Area demo day",
      startDate: addDays(TODAY, 2),
      location: "Oakland, CA",
    });
  });

  it("counts the Catalogue, its Sources, and every kind of likely duplicate", async () => {
    expect(await readCatalogueHealth(scratch.db)).toEqual({
      profiles: 11,
      nameKeys: 8,
      perSource: [
        { source: "pear", profiles: 1 },
        { source: "sec-form-d", profiles: 3 },
        { source: "show-hn", profiles: 1 },
        { source: "yc", profiles: 6 },
      ],
      // "Four", "Seven" and "Nine". An Archived row is still counted here: the section says how
      // much of the Catalogue there is, not how much of it the app shows. See docs/adr/0031.
      siblingGroups: 3,
      // `shared.example`, under the `name_key`s "two" and "three". `seven.example` is one
      // `name_key` under two Sources, which is a Sibling group and not this.
      sharedWebsiteGroups: 1,
      // The three Listings of the LLM workshop: one group, two rows more than the Events the
      // Sources between them hold.
      duplicateEventGroups: 1,
      duplicateEventRows: 2,
      // "Five".
      growthStage: 1,
      // "Eight" and "Nine", and "Nine"'s live Sibling is not archived.
      archived: 2,
      // "Eight" alone: "Nine" keeps its record under the Sibling that is not archived.
      archivedCompanies: 1,
      archivedPerReason: [
        { reason: "retired-source", profiles: 1, companies: 1 },
        { reason: "source-stated-exit", profiles: 1, companies: 0 },
      ],
    });
  });

  it("counts a Company archived for both reasons under each of them", async () => {
    // One company, two Sources, both rows archived and for different reasons: the Retired
    // Source's row by the migration, the live Source's row by ingest the next time that Source
    // stated an exit. One Company, counted under each reason, which is why the per-reason
    // `companies` can sum to more than `archivedCompanies`. See docs/coverage.md.
    await company({
      name: "Both",
      source: "show-hn",
      minute: 20,
      archived: "retired-source",
    });
    await company({
      name: "Both",
      source: "yc",
      minute: 21,
      archived: "source-stated-exit",
    });

    const health = await readCatalogueHealth(scratch.db);

    expect(health.archived).toBe(4);
    expect(health.archivedCompanies).toBe(2);
    expect(health.archivedPerReason).toEqual([
      { reason: "retired-source", profiles: 2, companies: 2 },
      { reason: "source-stated-exit", profiles: 2, companies: 1 },
    ]);
  });

  it("counts an empty Catalogue as empty rather than failing", async () => {
    await scratch.db.delete(eventAttendances);
    await scratch.db.delete(events);
    await scratch.db.delete(profiles);

    expect(await readCatalogueHealth(scratch.db)).toEqual({
      profiles: 0,
      nameKeys: 0,
      perSource: [],
      siblingGroups: 0,
      sharedWebsiteGroups: 0,
      duplicateEventGroups: 0,
      duplicateEventRows: 0,
      growthStage: 0,
      archived: 0,
      archivedCompanies: 0,
      archivedPerReason: [
        { reason: "retired-source", profiles: 0, companies: 0 },
        { reason: "source-stated-exit", profiles: 0, companies: 0 },
      ],
    });
  });
});

describe("the whole report", () => {
  beforeEach(async () => {
    const acme = await company({
      name: "Acme Robotics",
      sector: "hardware-robotics",
      stage: "seed",
      website: "https://acme-robotics.example",
      location: "Berkeley, CA",
      founders: [{ name: "Ada Lovelace" }],
      minute: 1,
    });
    await company({
      name: "Sprocket Finance",
      sector: "fintech",
      stage: "series-a",
      source: "sec-form-d",
      minute: 2,
    });
    await newsItem({
      profileId: acme,
      slug: "acme-raises",
      confidence: 0.9,
      publishedAt: new Date(NOW.getTime() - 3 * DAY),
    });
    await event({
      name: "A Bay Area demo day",
      startDate: addDays(TODAY, 2),
      location: "San Francisco, CA",
      attendees: [acme],
      url: "https://events.example/a-bay-area-demo-day",
    });
    // A second Listing of that Event, so the duplicate-Event figures are measured against a
    // Catalogue that holds one — and so the no-names test below covers them.
    await event({
      name: "A Bay Area demo day",
      startDate: addDays(TODAY, 2),
      location: "San Francisco, CA",
      source: "cerebral-valley-sf",
      url: "https://events.example/a-bay-area-demo-day?utm_source=cerebralvalley",
    });
  });

  it("parses as a coverage report, with one entry per persona", async () => {
    const report = await readCoverageReport(scratch.db, {
      personas: COVERAGE_PERSONAS,
      clock: CLOCK,
    });

    expect(coverageReportSchema.parse(report)).toEqual(report);
    expect(report.personas.map((persona) => persona.id)).toEqual(
      COVERAGE_PERSONAS.map((persona) => persona.id),
    );
    expect(report.today).toBe(TODAY);
    expect(report.generatedAt).toBe(NOW.toISOString());
    expect(report.eventsPerWeek).toHaveLength(COVERAGE_EVENT_WEEKS);
    expect(report.catalogue.profiles).toBe(2);
    // The two Listings of the demo day: one group, one extra row, one Event in its week.
    expect(report.catalogue.duplicateEventGroups).toBe(1);
    expect(report.catalogue.duplicateEventRows).toBe(1);
    expect(report.eventsPerWeek[0]?.events).toBe(1);
  });

  /** What `--json <path>` writes, read back: the file is the contract, not the object. */
  it("writes JSON that parses as a coverage report", async () => {
    const report = await readCoverageReport(scratch.db, {
      personas: COVERAGE_PERSONAS,
      clock: CLOCK,
    });

    const written: unknown = JSON.parse(JSON.stringify(report, null, 2));

    expect(coverageReportSchema.parse(written)).toEqual(report);
  });

  it("reports only the personas it was asked for", async () => {
    const report = await readCoverageReport(scratch.db, {
      personas: [COVERAGE_PERSONAS[2]!],
      clock: CLOCK,
    });

    expect(report.personas).toHaveLength(1);
    expect(report.personas[0]?.id).toBe("devtools-infra");
  });

  /**
   * The output carries counts, percentages, persona ids and descriptions, Source slugs and
   * dates, and nothing else. Asserted against the seeded Catalogue rather than left as an
   * intention, in both outputs, because the JSON is what a later Ticket will keep.
   *
   * Events are held to it too, since docs/adr/0033 added two figures counted from them: a
   * duplicate group is two numbers, never a title or a page.
   */
  it("names no company, website, Founder or Event, in the Markdown or the JSON", async () => {
    const report = await readCoverageReport(scratch.db, {
      personas: COVERAGE_PERSONAS,
      clock: CLOCK,
    });

    const rendered = [
      formatCoverageMarkdown(report),
      JSON.stringify(report),
    ].map((output) => output.toLowerCase());

    const seeded = await scratch.db
      .select({
        name: profiles.name,
        website: profiles.website,
        founders: profiles.founders,
      })
      .from(profiles);

    const listed = await scratch.db
      .select({ name: events.name, url: events.url, id: events.id })
      .from(events);

    expect(seeded).not.toHaveLength(0);
    expect(listed).not.toHaveLength(0);

    for (const listing of listed) {
      for (const output of rendered) {
        for (const value of [listing.name, listing.url, listing.id]) {
          expect(output).not.toContain(value.toLowerCase());
        }
      }
    }

    for (const row of seeded) {
      const forbidden = [
        row.name,
        row.website,
        ...(row.founders ?? []).map((founder) => founder.name),
      ].filter((value): value is string => value !== null);

      expect(forbidden).not.toHaveLength(0);

      for (const output of rendered) {
        for (const value of forbidden) {
          expect(output).not.toContain(value.toLowerCase());
        }
      }
    }
  });
});

/**
 * The report run as the role it will really connect as. A database of its own, logged in as the
 * ingest role for good, the way `db/ingest-role.test.ts` does it: `scratch.as()` only changes
 * the current user, and a session that began as the superuser can still `set role` back.
 *
 * This is the proof the report reads no per-user data. That role holds no grant on `swipes`,
 * `user_profiles` or `auth.users` at all (docs/adr/0013), and a missing grant is refused before
 * RLS is ever consulted — so a query here that reached for one of them would fail rather than
 * return rows, and the report completing is the assertion.
 */
describe("run as the ingest role", () => {
  let session: ScratchDb;

  beforeAll(async () => {
    session = await createScratchDb();
    await session.createUser(JACK);

    const [row] = await session.db
      .insert(profiles)
      .values({
        source: "yc",
        name: "Ingest Role Fixture",
        description: "Seeded before the session changed role.",
        sector: "ai-ml",
        stage: "seed",
        website: "https://ingest-role-fixture.example",
        location: "San Francisco, CA",
        provenance: {
          name: "scraped",
          description: "scraped",
          sector: "scraped",
          stage: "enriched",
          website: "scraped",
          location: "scraped",
          founders: null,
          links: null,
        },
      })
      .returning({ id: profiles.id });

    const profileId = row!.id;

    await session.db.insert(newsItems).values({
      profileId,
      title: "An article about the fixture",
      url: "https://news.example/ingest-role-fixture",
      publishedAt: new Date(NOW.getTime() - DAY),
      sourceName: "Techmeme",
      confidence: 0.9,
    });

    const [eventRow] = await session.db
      .insert(events)
      .values({
        source: "techmeme-events",
        externalId: "ingest-role-fixture",
        name: "An Event the fixture attends",
        startDate: addDays(TODAY, 4),
        location: "San Francisco, CA",
        url: "https://events.example/ingest-role-fixture",
      })
      .returning({ id: events.id });

    await session.db
      .insert(eventAttendances)
      .values({ eventId: eventRow!.id, profileId });

    // A swipe and a User Profile exist, so "the report completes" means it did not read them
    // rather than that there was nothing there to read.
    await session.db
      .insert(swipes)
      .values({ userId: JACK, profileId, decision: "keep" });
    await session.db.insert(userProfiles).values({ userId: JACK });

    await session.client.exec(`set session authorization ${INGEST_ROLE}`);
  }, 60_000);

  afterAll(async () => {
    await session?.close();
  });

  it("really is the ingest role, which cannot read a swipe", async () => {
    const { rows } = await session.client.query(
      "select current_user, session_user",
    );
    expect(rows).toEqual([
      { current_user: INGEST_ROLE, session_user: INGEST_ROLE },
    ]);

    await expect(session.client.query("select * from swipes")).rejects.toThrow(
      /permission denied for table swipes/,
    );
  });

  it("runs the whole report through to a parsed result", async () => {
    const report = await readCoverageReport(session.db, {
      personas: COVERAGE_PERSONAS,
      clock: CLOCK,
    });

    expect(coverageReportSchema.parse(report)).toEqual(report);
    expect(report.catalogue.profiles).toBe(1);
    expect(report.personas).toHaveLength(COVERAGE_PERSONAS.length);
    expect(report.personas[0]?.deck.count).toBe(1);
    expect(report.personas[0]?.deck.measures.recent_news.count).toBe(1);
    expect(report.personas[0]?.deck.measures.upcoming_event.count).toBe(1);
  });

  /**
   * The ingest role may UPDATE `profiles` (docs/adr/0013), so the only thing standing between
   * the report and a write is the transaction it runs in. This is that: a write smuggled into
   * `readOnly`, which Postgres refuses whatever the role's grants.
   */
  it("cannot write through the transaction the report runs in", async () => {
    let refusal = "the write was accepted";

    try {
      await readOnly(session.db, async (tx) => {
        await tx
          .update(profiles)
          .set({ description: "A write the report must not be able to make." });
      });
    } catch (error) {
      // Drizzle wraps a failed query, so the reason is on the cause rather than the message.
      refusal =
        (error as { cause?: { message?: string } }).cause?.message ??
        (error as Error).message;
    }

    expect(refusal).toMatch(/read-only transaction/);
  });
});
