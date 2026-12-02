import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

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
import {
  collapseEventGroup,
  countDuplicateEvents,
  resolveEvents,
} from "../lib/ingest/event-identity";
import {
  measureProfileDuplicates,
  readOnly,
} from "../lib/ingest/measure-profile-duplicates";
import {
  BAY_AREA,
  citiesInArea,
  eventCitiesOf,
} from "../lib/location/bay-area";
import { NEWS_DISPLAY_THRESHOLD } from "../lib/news/match";
import { ARCHIVED_REASONS, notArchived } from "./archived";
import type { Database } from "./connection";
import {
  companyPartition,
  dealableByArea,
  deckScore,
  locationCity,
} from "./deck";
import {
  attendanceCount,
  diaryToday,
  excludedByTitle,
  isOnlineLocation,
  matchesAreaCity,
} from "./events";
import { NOT_STATED_STAGE, type Sector, type Stage } from "./profile-input";
import { fromLiveSource } from "./retired-sources";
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
 * Profile not in an excluded Sector, not from a Retired Source, and not ruled out by the
 * persona's area (`dealableByArea`, docs/adr/0034), ranked by `deckScore` — the Deck's own
 * exported scoring function, not a copy of it — and one row per `company_id`, the Sibling the
 * same
 * `(score, created_at, id)` window picks. The outer order is the same three columns again, so
 * `top50` below is the first 50 cards the app would deal.
 */
export async function readPersonaDeck(
  db: Database,
  persona: CoveragePersona,
  { now, today }: CoverageClock,
): Promise<CoverageDeckRow[]> {
  const userProfile = personaUserProfile(persona.userProfile);
  const score = deckScore(db, userProfile);

  /**
   * Every Company Profile the persona could be dealt, each carrying its score, its own
   * location's city and its place among its Siblings. The same window `readDeckPage` builds:
   * `sibling_rank` is 1 for the Sibling that stands for the company.
   *
   * There is no swipe clause, because a persona has swiped nothing — and could not have, since
   * the role this runs as cannot read `swipes` at all.
   */
  const dealable = db
    .select({
      id: profiles.id,
      // Four subqueries in this statement key on a company, so each names its key differently:
      // Drizzle writes a subquery's selected expression unqualified in a join condition, and
      // four columns called `company_key` would be ambiguous rather than joined.
      companyKey: companyPartition.as("company_key"),
      createdAt: profiles.createdAt,
      sector: profiles.sector,
      stage: profiles.stage,
      ownCity: locationCity.as("own_city"),
      score: score.as("score"),
      siblingRank:
        sql<number>`row_number() over (partition by ${companyPartition} order by ${score} desc, ${profiles.createdAt} desc, ${profiles.id} desc)`.as(
          "sibling_rank",
        ),
    })
    .from(profiles)
    .where(
      and(
        notInArray(profiles.sector, userProfile.excludedSectors),
        // At the same point `readDeckPage` applies it: before the window, so a company a
        // Retired Source and a live one both found is counted under the live Source's row
        // rather than dropping out of the report. See docs/adr/0025.
        fromLiveSource,
        // And the same for an Archived row, at the same point and for the same reason. The
        // parity test in `db/coverage.test.ts` is what holds this Deck and `readDeckPage`'s to
        // the same answer, so an Archived lone company is absent from every cohort here exactly
        // as it is absent from the Deck. See docs/adr/0031.
        notArchived,
        // Same point, same reason, for the same predicate `readDeckPage` applies: a persona
        // whose area rules a company out must count it as absent, not as present under a
        // Sibling it outranks. See docs/adr/0034.
        dealableByArea(db, userProfile),
      ),
    )
    .as("dealable");

  /**
   * What the dealt card's fill rule can reach, per company rather than per row: whether any of
   * a `company_id`'s Company Profiles states each fillable field, and the city of the location
   * the newest of them that states one carries.
   *
   * Grouped over every Company Profile, with neither the Sector exclusion nor `fromLiveSource`,
   * because `filled` in `db/deck.ts` fills from a Sibling without consulting either — two
   * Sources can place one company in different Sectors, and the card still shows the website the
   * excluded or retired row stated. `(array_agg(… order by …))[1]` is the newest stating Sibling:
   * rows that state no location sort last, so the first element is a stated city or, where no
   * Sibling states one, null.
   */
  const perCompany = db
    .select({
      companyKey: companyPartition.as("per_company_key"),
      website: sql<boolean>`bool_or(${profiles.website} is not null)`.as(
        "website",
      ),
      location: sql<boolean>`bool_or(${profiles.location} is not null)`.as(
        "location",
      ),
      founders: sql<boolean>`bool_or(${profiles.founders} is not null)`.as(
        "founders",
      ),
      statedCity: sql<
        string | null
      >`(array_agg(${locationCity} order by (${profiles.location} is null) asc, ${profiles.createdAt} desc, ${profiles.id} desc))[1]`.as(
        "stated_city",
      ),
    })
    .from(profiles)
    .groupBy(companyPartition)
    .as("per_company");

  // The News window: the `RECENT_NEWS_DAYS` before `now`, both ends inclusive. An article
  // published after `now` — a Source stating a future date — is not news from the last 90 days
  // and is not counted.
  const newsFrom = new Date(
    now.getTime() - RECENT_NEWS_DAYS * 24 * 60 * 60 * 1000,
  );

  /**
   * The companies, by `company_id`, that have News the News page would show and that is recent;
   * and the companies with an Attendance at an Event still to come. Joined below on `company_id`
   * rather than asked per row, so a Sibling's Attribution or Attendance answers for the company
   * — the same collapsing `readNewsForProfile` and `persistEvents` arrange, per docs/adr/0024
   * and docs/adr/0028.
   */
  const withRecentNews = db
    .selectDistinct({ companyKey: companyPartition.as("news_company_key") })
    .from(newsItems)
    .innerJoin(profiles, eq(profiles.id, newsItems.profileId))
    .where(
      and(
        gte(newsItems.confidence, NEWS_DISPLAY_THRESHOLD),
        gte(newsItems.publishedAt, newsFrom),
        lte(newsItems.publishedAt, now),
      ),
    )
    .as("with_recent_news");

  const withUpcomingEvent = db
    .selectDistinct({ companyKey: companyPartition.as("event_company_key") })
    .from(eventAttendances)
    .innerJoin(profiles, eq(profiles.id, eventAttendances.profileId))
    .innerJoin(events, eq(events.id, eventAttendances.eventId))
    .where(
      sql`coalesce(${events.endDate}, ${events.startDate}) >= ${today}::date`,
    )
    .as("with_upcoming_event");

  /** The city of the location the dealt card shows: its own, or the filling Sibling's. */
  const dealtCity = sql<
    string | null
  >`coalesce(${dealable.ownCity}, ${perCompany.statedCity})`;

  const rows = await db
    .select({
      id: dealable.id,
      matching: and(
        inArray(dealable.sector, [...persona.userProfile.sectors]),
        inArray(dealable.stage, [...persona.userProfile.stages]),
      )!,
      website: perCompany.website,
      location: perCompany.location,
      founders: perCompany.founders,
      bay_area_location: inArray(dealtCity, [...citiesInArea(BAY_AREA)]),
      sector_known: sql<boolean>`${dealable.sector} <> ${UNSTATED_SECTOR}`,
      stage_known: sql<boolean>`${dealable.stage} <> ${UNSTATED_STAGE}`,
      recent_news: sql<boolean>`${withRecentNews.companyKey} is not null`,
      upcoming_event: sql<boolean>`${withUpcomingEvent.companyKey} is not null`,
    })
    .from(dealable)
    .innerJoin(perCompany, eq(perCompany.companyKey, dealable.companyKey))
    .leftJoin(
      withRecentNews,
      eq(withRecentNews.companyKey, dealable.companyKey),
    )
    .leftJoin(
      withUpcomingEvent,
      eq(withUpcomingEvent.companyKey, dealable.companyKey),
    )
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
 *
 * **Events, not rows.** The Listings in the window are grouped by `resolveEvents` and each group
 * counted once, with the same preference and the same fill `readDiary` applies, so an Event two
 * Sources cross-listed is one Event in its week rather than two or three. That is docs/adr/0033,
 * and it is why this counts in TypeScript rather than in a `group by`: the identity rules are a
 * pure function over rows, and a second description of them in SQL is the drift this report is
 * written to avoid everywhere else.
 */
export async function readEventsPerWeek(
  db: Database,
  { today }: Pick<CoverageClock, "today">,
): Promise<EventWeek[]> {
  const bayAreaCities = citiesInArea(BAY_AREA);
  const inTheArea = matchesAreaCity(bayAreaCities);
  const weekOf = sql<number>`floor((${events.startDate} - ${today}::date) / 7)`;

  /**
   * The Listings in the window, each labelled with the week it starts in, and each carrying what
   * the identity rules and the fill rule read. The filters are `readDiary`'s own, for a reader
   * with no Keeps.
   */
  const listings = await db
    .select({
      id: events.id,
      source: events.source,
      externalId: events.externalId,
      attendances: attendanceCount.mapWith(Number),
      name: events.name,
      startDate: events.startDate,
      startTime: events.startTime,
      endDate: events.endDate,
      location: events.location,
      url: events.url,
      week: weekOf.mapWith(Number),
    })
    .from(events)
    .where(
      and(
        sql`${events.startDate} >= ${today}::date`,
        // `::int` because an uncast parameter beside a `date` is ambiguous to Postgres, which
        // refuses `date + unknown` rather than guessing at a number of days.
        sql`${events.startDate} < ${today}::date + ${COVERAGE_EVENT_WEEKS * 7}::int`,
        or(isNull(events.location), isOnlineLocation, inTheArea),
        sql`not (${excludedByTitle})`,
      ),
    );

  /**
   * Whether a shown `location` names a Bay Area city, read with `eventCitiesOf` rather than with
   * `matchesAreaCity` in Postgres: the location a group is shown with can be filled from a
   * sibling Listing, so the question is asked of the collapsed Event and not of a row. The two
   * are the same rule — `db/events.test.ts` holds the SQL and `eventCitiesOf` to the same
   * answers for every location in the fixture — so reading it here measures the same Diary.
   */
  const statesAreaCity = (location: string | null): boolean =>
    location !== null &&
    eventCitiesOf(location).some((city) => bayAreaCities.includes(city));

  const byId = new Map(listings.map((listing) => [listing.id, listing]));
  const counted = new Map<
    number,
    { events: number; bayAreaLocation: number }
  >();

  for (const group of resolveEvents(listings).groups) {
    // Every id in a group came from `listings`, so every lookup answers.
    const event = collapseEventGroup(group.map((id) => byId.get(id)!));
    const tally = counted.get(event.week) ?? { events: 0, bayAreaLocation: 0 };

    counted.set(event.week, {
      events: tally.events + 1,
      bayAreaLocation:
        tally.bayAreaLocation + (statesAreaCity(event.location) ? 1 : 0),
    });
  }

  // Every week is reported, including the empty ones: "nothing is happening in three weeks" is
  // a finding, and a table with a row missing reads as a bug in the report.
  return Array.from({ length: COVERAGE_EVENT_WEEKS }, (_unused, week) => ({
    week,
    start: addDays(today, week * 7),
    end: addDays(today, week * 7 + 7),
    events: counted.get(week)?.events ?? 0,
    bayAreaLocation: counted.get(week)?.bayAreaLocation ?? 0,
  }));
}

/**
 * The Catalogue's own shape, computed once: how much of it there is, how it is split by Source,
 * and the two kinds of likely duplicate — the Siblings the Deck collapses on read, and the
 * companies sharing a website host under different `company_id`s, which nothing collapses.
 *
 * Every count here is of the whole Catalogue, Retired Sources and Archived rows included, and
 * `perSource` still names them. That is the point of the section: retiring a Source or archiving
 * a company stops the app showing those rows and leaves them in the Catalogue, so a report that
 * hid them would stop saying how much of the Catalogue is not shown. See docs/adr/0025 and
 * docs/adr/0031.
 *
 * `siblingGroups` reuses `measureProfileDuplicates`: its `worstOffenders` are the Companies
 * held under more than one Source, which is what a Sibling group is since docs/adr/0028. Only
 * the length of that list is used; the names in it are a company's, so none of them reaches the
 * output.
 *
 * `nameKeys` stays a count of distinct `name_key`s, and is not a count of Companies: it says how
 * many different names the Catalogue holds, which is worth knowing beside `profiles` whatever
 * identity those rows resolve to.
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
   * Catalogue health's own half of docs/adr/0031: how much of the Catalogue is hidden, and why.
   * Aggregates and nothing else — a count and a reason slug, which names a decision rather than
   * a company, exactly as a Source slug does in `perSource`.
   *
   * `archived` counts Company Profiles, and `archivedCompanies` counts Companies every one of
   * whose Profiles is archived, by `companyPartition`. The two differ by design: a company a
   * live Source also found keeps its record and loses only its retired Source's row, so it
   * raises the first count and not the second. That difference is the number worth reading, and
   * it is why these are not one measure.
   */
  const perCompanyArchived = db
    .select({
      companyKey: companyPartition.as("archived_company_key"),
      // The reasons the group's rows carry, as an array, so a Company that is archived for both
      // is counted under each below. Null entries cannot occur: every row in a wholly archived
      // group states a reason, by the check constraint.
      reasons: sql<string[]>`array_agg(distinct ${profiles.archivedReason})`.as(
        "reasons",
      ),
    })
    .from(profiles)
    .groupBy(companyPartition)
    .having(sql`bool_and(${profiles.archivedAt} is not null)`)
    .as("per_company_archived");

  const [archived] = await db
    .select({ profiles: count() })
    .from(profiles)
    .where(isNotNull(profiles.archivedAt));

  const [archivedCompanies] = await db
    .select({ companies: count() })
    .from(perCompanyArchived);

  const archivedProfilesPerReason = await db
    .select({ reason: profiles.archivedReason, profiles: count() })
    .from(profiles)
    .where(isNotNull(profiles.archivedAt))
    .groupBy(profiles.archivedReason);

  const archivedCompaniesPerReason = await db
    .select({
      reason: sql<string>`unnest(${perCompanyArchived.reasons})`.as("reason"),
      companies: count(),
    })
    .from(perCompanyArchived)
    .groupBy(sql`1`);

  /**
   * Both breakdowns, one row per reason, in `ARCHIVED_REASONS` order and with a zero for a
   * reason nothing holds: a reason missing from the table reads as a bug in the report, the same
   * argument `readEventsPerWeek` makes for reporting an empty week.
   *
   * A Company archived for both reasons — a retired Sibling and a live one its Source now states
   * has exited — is counted under each, so `companies` here can sum to more than
   * `archivedCompanies`. `docs/coverage.md` says so. `profiles` cannot: a row holds one reason.
   */
  const archivedPerReason = ARCHIVED_REASONS.map((reason) => ({
    reason,
    profiles:
      archivedProfilesPerReason.find((row) => row.reason === reason)
        ?.profiles ?? 0,
    companies:
      archivedCompaniesPerReason.find((row) => row.reason === reason)
        ?.companies ?? 0,
  }));

  /**
   * A `website`'s host, read off `profiles.website_host` rather than reduced here: the column is
   * generated by the expression `websiteHostOf` in `db/schema.ts` holds, so the Catalogue is
   * described one way and this report cannot drift from what the identity rules compare. It is
   * null exactly when `website` is. See docs/adr/0028.
   */
  const hosts = db
    .select({
      host: profiles.websiteHost,
      companyKey: companyPartition.as("host_company_key"),
    })
    .from(profiles)
    .where(isNotNull(profiles.websiteHost))
    .as("hosts");

  /**
   * The hosts more than one Company holds, which is the kind of likely duplicate nothing
   * collapses: an acquisition whose acquirer's site it now redirects to, say, which
   * docs/adr/0028's rules report as `probable` and deliberately leave apart. Counted by
   * `company_id` rather than by `name_key`, so the Siblings those rules did join — "Cambio" and
   * "Cambio AI" at one host — are one company here and not a group to go and look at.
   */
  const shared = db
    .select({ host: hosts.host })
    .from(hosts)
    .groupBy(hosts.host)
    .having(sql`count(distinct ${hosts.companyKey}) > 1`)
    .as("shared");

  const [sharedWebsites] = await db.select({ groups: count() }).from(shared);

  /**
   * The third kind of duplicate, and the only one on the events side: `events` rows that are one
   * Event, which the Diary and the Events tab collapse on read per docs/adr/0033.
   *
   * Counted over the whole table, with none of the Diary's filters — this says how much
   * cross-listing the Sources are doing, not how much of it a reader would have met — and in
   * TypeScript, by the same `resolveEvents` those readers run, because the rules are a pure
   * function over rows and a second description of them in SQL could only drift from it. The
   * answer is two numbers: no Event's name, URL or id reaches the report.
   */
  const listings = await db
    .select({
      id: events.id,
      source: events.source,
      externalId: events.externalId,
      name: events.name,
      startDate: events.startDate,
      startTime: events.startTime,
      location: events.location,
      url: events.url,
    })
    .from(events);

  const duplicateEvents = countDuplicateEvents(listings);

  return {
    profiles: counts?.profiles ?? 0,
    nameKeys: counts?.nameKeys ?? 0,
    perSource,
    siblingGroups: duplicates.worstOffenders.length,
    sharedWebsiteGroups: sharedWebsites?.groups ?? 0,
    duplicateEventGroups: duplicateEvents.groups,
    duplicateEventRows: duplicateEvents.rows,
    growthStage: growth?.profiles ?? 0,
    archived: archived?.profiles ?? 0,
    archivedCompanies: archivedCompanies?.companies ?? 0,
    archivedPerReason,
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

    // One persona at a time: each is a scan of the whole Catalogue, and they share one
    // connection, so starting four at once would only queue them.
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
