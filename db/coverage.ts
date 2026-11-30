import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import type { CoveragePersona } from "../lib/coverage/personas";
import {
  COVERAGE_EVENT_WEEKS,
  RECENT_NEWS_DAYS,
  TOP_COHORT_SIZE,
  coverageReportSchema,
  share,
  type CatalogueHealth,
  type CoverageCohort,
  type CoverageReport,
  type EventWeek,
  type PersonaCoverage,
} from "../lib/coverage/report";
import { measureProfileDuplicates, readOnly } from "../lib/ingest/measure-profile-duplicates";
import { BAY_AREA, citiesInArea } from "../lib/location/bay-area";
import { NEWS_DISPLAY_THRESHOLD } from "../lib/news/match";
import type { Database } from "./connection";
import { deckScore, locationCity } from "./deck";
import {
  diaryToday,
  excludedByTitle,
  isOnlineLocation,
  matchesAreaCity,
} from "./events";
import {
  NOT_STATED_STAGE,
  type Sector,
  type Stage,
} from "./profile-input";
import { eventAttendances, events, newsItems, profiles } from "./schema";
import type { UserProfile } from "./user-profile";
import type { UserProfileInput } from "./user-profile-input";

/**
 * The Deck coverage report: how many companies each persona's Deck holds, and how many of them
 * carry what a student needs to act. Read-only, aggregate-only, and deliberately built on the
 * Deck's and the Diary's own exported predicates rather than on a second description of them —
 * see `db/coverage.test.ts`, whose parity tests are what stop this measuring a Deck the app does
 * not deal.
 *
 * Reads `profiles`, `news_items`, `events` and `event_attendances` and nothing else, which is
 * what lets it run as `rolodeck_ingest` (docs/adr/0013): that role cannot reach `swipes`,
 * `user_profiles` or `auth.users` at all, so a query here that tried to read per-user data would
 * be refused by Postgres rather than answered. There is no swipe clause in the Deck below for
 * the same reason there is no User: a persona has swiped nothing.
 */

/**
 * The Sector and the Stage that record a Source's silence rather than naming anything: `other`
 * is the honest answer when no Sector fits and `not-stated` when no round could be derived, both
 * deliberate per CONTEXT.md and docs/adr/0015. `sector_known` and `stage_known` count the
 * companies whose fields say something a reader can act on, which is why these two are what
 * they are measured against. Typed, so a value renamed in the closed list fails the typecheck.
 */
const UNSTATED_SECTOR: Sector = "other";
const UNSTATED_STAGE: Stage = NOT_STATED_STAGE;

/** The Stage the report counts as a proxy for a public or acquired company. */
const GROWTH_STAGE: Stage = "growth";

/** The report's own notion of now, so every date measure in one report agrees. */
export type CoverageClock = {
  /** The instant the report was taken. Injectable, so a test can fix it. */
  readonly now: Date;
  /** `diaryToday(now)`: today in the Diary's time zone, which every date measure is relative to. */
  readonly today: string;
};

export function coverageClock(now: Date = new Date()): CoverageClock {
  return { now, today: diaryToday(now) };
}

/**
 * A persona's stated preferences as the Deck ranks by them. The one place the settings page's
 * `snake_case` boundary shape is converted into the ranking shape, matching what
 * `writeUserProfile` stores for a real User — so a persona ranks the Deck exactly as a User who
 * had saved that same form would.
 */
export function personaUserProfile(input: UserProfileInput): UserProfile {
  return {
    sectors: input.sectors,
    stages: input.stages,
    area: input.area,
    excludedSectors: input.excluded_sectors,
  };
}

/**
 * One company as the report counts it: the dealt Company Profile's id, whether it is in the
 * persona's `matching` cohort, and the eight measures. Internal — `id` is here so the parity
 * test can hold this to `readDeckPage`, and is dropped before anything is reported. The public
 * `CoverageReport` has no field that could hold one.
 */
export type CoverageDeckRow = {
  readonly id: string;
  readonly matching: boolean;
  readonly website: boolean;
  readonly location: boolean;
  readonly founders: boolean;
  readonly bay_area_location: boolean;
  readonly sector_known: boolean;
  readonly stage_known: boolean;
  readonly recent_news: boolean;
  readonly upcoming_event: boolean;
};

/**
 * Every company in `persona`'s Deck, in Deck order, each carrying its measures.
 *
 * The Deck is `readDeckPage`'s, minus the paging and minus the swipe clause: every Company
 * Profile not in an excluded Sector, ranked by `deckScore` — the Deck's own exported scoring
 * function, not a copy of it — and one row per `name_key`, the Sibling the same
 * `(score, created_at, id)` window picks. The outer order is the same three columns again, so
 * `top50` below is the first 50 cards the app would deal.
 */
export async function readPersonaDeck(
  db: Database,
  persona: CoveragePersona,
  { now, today }: CoverageClock,
): Promise<CoverageDeckRow[]> {
  const userProfile = personaUserProfile(persona.userProfile);
  const score = deckScore(userProfile);

  const dealable = db
    .select({
      id: profiles.id,
      nameKey: profiles.nameKey,
      createdAt: profiles.createdAt,
      sector: profiles.sector,
      stage: profiles.stage,
      score: score.as("score"),
      siblingRank:
        sql<number>`row_number() over (partition by ${profiles.nameKey} order by ${score} desc, ${profiles.createdAt} desc, ${profiles.id} desc)`.as(
          "sibling_rank",
        ),
    })
    .from(profiles)
    .where(notInArray(profiles.sector, userProfile.excludedSectors))
    .as("dealable");

  /**
   * Whether this company states `column` anywhere: on the dealt row itself or on any Sibling.
   * The same fill the dealt card applies, as an existence test — `filled` in `db/deck.ts` reads
   * the newest Sibling that states the field, and "the newest one that states it exists" and
   * "some one of them states it" are the same question. `profiles` here is a fresh scan of the
   * table, not the one inside `dealable`, which is what makes this a Sibling lookup.
   */
  const statedAnywhere = (column: AnyPgColumn): SQL<boolean> =>
    sql<boolean>`exists (select 1 from ${profiles} where ${profiles.nameKey} = ${dealable.nameKey} and ${column} is not null)`;

  /**
   * The city of the location the dealt card shows, by `locationCity`'s rule applied to the
   * filled value: the dealt row's own location where it states one, else the newest Sibling
   * that does. Written as two subqueries and a `coalesce` rather than by coalescing the
   * locations first, because `locationCity` is `db/deck.ts`'s own expression over
   * `profiles.location` and reusing it unchanged is the point — inside each subquery it reads
   * that subquery's own row.
   */
  const dealtCity = sql<string | null>`coalesce(
    (select ${locationCity} from ${profiles}
      where ${profiles.id} = ${dealable.id} and ${profiles.location} is not null),
    (select ${locationCity} from ${profiles}
      where ${profiles.nameKey} = ${dealable.nameKey}
        and ${profiles.id} <> ${dealable.id}
        and ${profiles.location} is not null
      order by ${profiles.createdAt} desc, ${profiles.id} desc
      limit 1)
  )`;

  // The News window: the `RECENT_NEWS_DAYS` before `now`, both ends inclusive. An article
  // published after `now` — a Source stating a future date — is not news from the last 90 days
  // and is not counted.
  const newsFrom = new Date(
    now.getTime() - RECENT_NEWS_DAYS * 24 * 60 * 60 * 1000,
  );

  const rows = await db
    .select({
      id: dealable.id,
      matching: and(
        inArray(dealable.sector, [...persona.userProfile.sectors]),
        inArray(dealable.stage, [...persona.userProfile.stages]),
      )!,
      website: statedAnywhere(profiles.website),
      location: statedAnywhere(profiles.location),
      founders: statedAnywhere(profiles.founders),
      bay_area_location: inArray(dealtCity, [...citiesInArea(BAY_AREA)]),
      sector_known: sql<boolean>`${dealable.sector} <> ${UNSTATED_SECTOR}`,
      stage_known: sql<boolean>`${dealable.stage} <> ${UNSTATED_STAGE}`,
      recent_news: sql<boolean>`exists (
        select 1 from ${newsItems}
          inner join ${profiles} on ${profiles.id} = ${newsItems.profileId}
         where ${profiles.nameKey} = ${dealable.nameKey}
           and ${newsItems.confidence} >= ${NEWS_DISPLAY_THRESHOLD}
           and ${newsItems.publishedAt} >= ${newsFrom.toISOString()}::timestamptz
           and ${newsItems.publishedAt} <= ${now.toISOString()}::timestamptz
      )`,
      upcoming_event: sql<boolean>`exists (
        select 1 from ${eventAttendances}
          inner join ${profiles} on ${profiles.id} = ${eventAttendances.profileId}
          inner join ${events} on ${events.id} = ${eventAttendances.eventId}
         where ${profiles.nameKey} = ${dealable.nameKey}
           and coalesce(${events.endDate}, ${events.startDate}) >= ${today}::date
      )`,
    })
    .from(dealable)
    .where(sql`${dealable.siblingRank} = 1`)
    .orderBy(desc(dealable.score), desc(dealable.createdAt), desc(dealable.id));

  // Every measure is a Postgres boolean, but which JavaScript value a driver hands back for one
  // is the driver's business, so each is read as a truth value rather than trusted to be one.
  return rows.map((row) => ({
    id: row.id,
    matching: row.matching === true,
    website: row.website === true,
    location: row.location === true,
    founders: row.founders === true,
    bay_area_location: row.bay_area_location === true,
    sector_known: row.sector_known === true,
    stage_known: row.stage_known === true,
    recent_news: row.recent_news === true,
    upcoming_event: row.upcoming_event === true,
  }));
}

function cohort(rows: readonly CoverageDeckRow[]): CoverageCohort {
  const total = rows.length;
  const held = (measure: Exclude<keyof CoverageDeckRow, "id" | "matching">) =>
    share(rows.filter((row) => row[measure]).length, total);

  return {
    count: total,
    measures: {
      website: held("website"),
      location: held("location"),
      founders: held("founders"),
      bay_area_location: held("bay_area_location"),
      sector_known: held("sector_known"),
      stage_known: held("stage_known"),
      recent_news: held("recent_news"),
      upcoming_event: held("upcoming_event"),
    },
  };
}

/**
 * One persona's three cohorts, from its Deck rows. Pure, so the cohort arithmetic — including
 * what an empty cohort's percentages are — is testable without a database.
 *
 * `top50` is the front of the Deck rather than a sample: it is what a reader actually sees in a
 * sitting, so it is the cohort that says whether the ranking is putting the usable cards first.
 */
export function summarisePersona(
  persona: CoveragePersona,
  rows: readonly CoverageDeckRow[],
): PersonaCoverage {
  return {
    id: persona.id,
    description: persona.description,
    deck: cohort(rows),
    matching: cohort(rows.filter((row) => row.matching)),
    top50: cohort(rows.slice(0, TOP_COHORT_SIZE)),
  };
}

/** `date` moved on by `days`, as a calendar date. `date` is `YYYY-MM-DD`; so is the answer. */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! + days))
    .toISOString()
    .slice(0, 10);
}

/**
 * The Bay Area Diary's next `COVERAGE_EVENT_WEEKS` weeks, by `start_date`, computed once rather
 * than per persona: the Diary filters by area and title and never by Sector or Stage, so every
 * persona reads the same Events.
 *
 * The filters are `readDiary`'s own exported predicates for area `"Bay Area"`, with the title
 * rule as it stands for a reader with no Keeps — no Kept company attends anything, so the
 * "unless a Kept company attends" half of that rule can never fire and what is left is
 * `not excludedByTitle`.
 *
 * The weeks tile `[today, today + 28)` by `start_date`, so an Event already under way on
 * `today` — one whose `start_date` is in the past and whose `end_date` is not — is in the Diary
 * and in none of these weeks. That is deliberate: these are weeks of Events starting, which is
 * what "is there anything to go to next week" asks.
 */
export async function readEventsPerWeek(
  db: Database,
  { today }: Pick<CoverageClock, "today">,
): Promise<EventWeek[]> {
  const bayAreaCities = citiesInArea(BAY_AREA);
  const inTheArea = matchesAreaCity(bayAreaCities);
  const weekOf = sql<number>`floor((${events.startDate} - ${today}::date) / 7)`;

  const counted = await db
    .select({
      week: weekOf.mapWith(Number).as("week"),
      events: count(),
      bayAreaLocation:
        sql<number>`count(*) filter (where ${inTheArea})`.mapWith(Number),
    })
    .from(events)
    .where(
      and(
        sql`${events.startDate} >= ${today}::date`,
        sql`${events.startDate} < ${today}::date + ${COVERAGE_EVENT_WEEKS * 7}`,
        or(isNull(events.location), isOnlineLocation, inTheArea),
        sql`not (${excludedByTitle})`,
      ),
    )
    .groupBy(weekOf);

  // Every week is reported, including the empty ones: "nothing is happening in three weeks" is
  // a finding, and a table with a row missing reads as a bug in the report.
  return Array.from({ length: COVERAGE_EVENT_WEEKS }, (_unused, week) => {
    const row = counted.find((candidate) => candidate.week === week);

    return {
      week,
      start: addDays(today, week * 7),
      end: addDays(today, week * 7 + 7),
      events: row?.events ?? 0,
      bayAreaLocation: row?.bayAreaLocation ?? 0,
    };
  });
}

/**
 * The Catalogue's own shape, computed once: how much of it there is, how it is split by Source,
 * and the two kinds of likely duplicate — the Siblings the Deck collapses on read, and the
 * companies sharing a website host under different `name_key`s, which nothing collapses.
 *
 * `siblingGroups` reuses `measureProfileDuplicates`: its `worstOffenders` are the `name_key`s
 * held under more than one Source, which is the same set as the `name_key`s held by more than
 * one Company Profile, because `profiles_source_name_key_idx` makes `(source, name_key)` unique
 * — two rows with one `name_key` cannot share a Source. Only the length of that list is used;
 * a `name_key` is a company's name, so none of it reaches the output.
 */
export async function readCatalogueHealth(
  db: Database,
): Promise<CatalogueHealth> {
  const duplicates = await measureProfileDuplicates(db);

  const [counts] = await db
    .select({
      profiles: count(),
      nameKeys: countDistinct(profiles.nameKey),
    })
    .from(profiles);

  const perSource = await db
    .select({ source: profiles.source, profiles: count() })
    .from(profiles)
    .groupBy(profiles.source)
    .orderBy(asc(profiles.source));

  const [growth] = await db
    .select({ profiles: count() })
    .from(profiles)
    .where(eq(profiles.stage, GROWTH_STAGE));

  /**
   * A `website`'s host: the scheme dropped, everything from the first `/` dropped, lower-cased,
   * and a leading `www.` stripped. Two levels, so the `www.` test and the strip read the host
   * once each rather than recomputing the whole expression three times.
   */
  const hosts = db
    .select({
      host:
        sql<string>`split_part(regexp_replace(lower(${profiles.website}), '^[a-z]+://', ''), '/', 1)`.as(
          "host",
        ),
      nameKey: profiles.nameKey,
    })
    .from(profiles)
    .where(isNotNull(profiles.website))
    .as("hosts");

  const stripped = db
    .select({
      host:
        sql<string>`case when ${hosts.host} like 'www.%' then substring(${hosts.host} from 5) else ${hosts.host} end`.as(
          "host",
        ),
      nameKey: hosts.nameKey,
    })
    .from(hosts)
    .as("stripped");

  const shared = db
    .select({ host: stripped.host })
    .from(stripped)
    .groupBy(stripped.host)
    .having(sql`count(distinct ${stripped.nameKey}) > 1`)
    .as("shared");

  const [sharedWebsites] = await db
    .select({ groups: count() })
    .from(shared);

  return {
    profiles: counts?.profiles ?? 0,
    nameKeys: counts?.nameKeys ?? 0,
    perSource,
    siblingGroups: duplicates.worstOffenders.length,
    sharedWebsiteGroups: sharedWebsites?.groups ?? 0,
    growthStage: growth?.profiles ?? 0,
  };
}

/**
 * The whole report, every query inside one `readOnly` transaction: Postgres itself refuses a
 * write in it, whatever the connecting role's grants, so "read-only" is a property of the
 * transaction rather than a promise about today's code. See `readOnly` in
 * `lib/ingest/measure-profile-duplicates.ts`.
 *
 * Parsed through `coverageReportSchema` on the way out, so what `--json` writes and what the
 * Markdown is rendered from are the same validated object.
 */
export async function readCoverageReport(
  db: Database,
  {
    personas,
    clock = coverageClock(),
  }: { personas: readonly CoveragePersona[]; clock?: CoverageClock },
): Promise<CoverageReport> {
  return readOnly(db, async (tx) => {
    const measured: PersonaCoverage[] = [];

    // One persona at a time: each is a correlated-subquery-heavy scan of the Catalogue, and
    // running four of them at once on one connection buys nothing.
    for (const persona of personas) {
      measured.push(
        summarisePersona(persona, await readPersonaDeck(tx, persona, clock)),
      );
    }

    return coverageReportSchema.parse({
      generatedAt: clock.now.toISOString(),
      today: clock.today,
      personas: measured,
      eventsPerWeek: await readEventsPerWeek(tx, clock),
      catalogue: await readCatalogueHealth(tx),
    });
  });
}
