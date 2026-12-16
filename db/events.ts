import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import {
  classifyEventRelevance,
  distinctiveNameWordsOf,
  RELEVANCE_TIERS,
  type RelevanceEvent,
  type RelevanceKeptCompany,
  type RelevanceMatch,
  type RelevanceTier,
} from "../lib/diary/relevance";
import {
  collapseEventGroup,
  resolveEvents,
  type ShownEventListing,
} from "../lib/ingest/event-identity";
import { plainVisibleText } from "../lib/ingest/plain-visible-text";
import {
  cleanEventTitle,
  stripTrailingDateTime,
} from "../lib/ingest/event-title";
import {
  isLumaSource,
  reduceLumaOrganizerName,
} from "../lib/ingest/luma-calendar";
import { notArchived, rowNotArchived } from "./archived";
import {
  nameKeyOfText,
  normaliseWebsiteHost,
  type HostMatchProfile,
} from "../lib/ingest/luma-event-hosts";
import {
  BAY_AREA,
  BAY_AREA_TIME_ZONE,
  citiesInArea,
  type Area,
} from "../lib/location/bay-area";
import { issueField } from "../lib/zod/issues";
import type { Database } from "./connection";
import {
  isNewestDecisionForCompany,
  readKeptProfiles,
  sameCompany,
} from "./deck";
import { eventInputSchema, type EventInput } from "./event-input";
import { sourceSchema } from "./ingest";
import type { IngestRejection, Sector } from "./profile-input";
import {
  eventAttendances,
  events,
  nameKeyOf,
  profiles,
  swipes,
} from "./schema";
import { readUserProfile } from "./user-profile";

/**
 * The Diary: the one write path into `events` and `event_attendances`, and the one read path
 * out of them. The events counterpart to `db/ingest.ts` and `db/deck.ts`, kept apart from both
 * because an Event is not a Company Profile and has its own natural key.
 */

/**
 * What a batch did, counted the way `IngestReport` counts Profiles, plus how many attendances
 * the batch left in place — the one number that says whether a Source's attendees matched
 * anything in the Deck at all.
 */
export type EventIngestReport = {
  readonly inserted: number;
  readonly updated: number;
  readonly rejected: number;
  readonly rejections: readonly IngestRejection[];
  readonly attendances: number;
};

/**
 * Writes a batch of Events from one Source, idempotently. Nobody owns them: an Event and the
 * Attendance a Source states at it are Catalogue, per docs/adr/0019.
 *
 * Idempotent on `(source, external_id)`, in the spirit of docs/adr/0008: re-running a Source
 * updates the Events it wrote before rather than adding them again. The Source's own id is the
 * key rather than the name because both events Sources publish one, and it is what survives
 * Techmeme correcting a name or a date.
 *
 * Attendance is replaced, not accumulated: each Event's links are rebuilt from what the Source
 * states today, so a company a Source stops listing stops being linked. Each attendee name is
 * matched to the Catalogue's Company Profiles on `name_key`, through `nameKeyOf` — the
 * expression that column is generated from — so a name matches here exactly when it would
 * collide there. The stated name is tried first; only when it matches no Profile is the name
 * Luma's own calendar-branding suffix would reduce it to tried instead, through
 * `reduceLumaOrganizerName` — so a Profile named literally "Acme Events" is matched by that
 * name and never loses out to a sibling reduction of some other attendee. A name, stated or
 * reduced, that matches nothing is not stored; nothing is invented to hold it.
 *
 * That reduction is only ever tried for a batch whose Source is Luma (`isLumaSource`): the
 * suffix it strips is Luma's own calendar branding, not a general convention, so a Techmeme or
 * accelerator attendee string that happens to end the same way is judged on its stated form
 * alone. Doing otherwise would infer an Attendance CONTEXT.md says is never inferred, for every
 * Source the suffix convention was never stated by.
 *
 * Throws on a Source name that is wrong, for the reason `persistProfiles` gives.
 */
/**
 * An Event's own free text — its `name` and its `location` — reduced to the words a person
 * would actually see, before anything here validates it. See Ticket #453 and
 * `lib/ingest/plain-visible-text.ts`: a calendar page can carry hidden instruction text the
 * same way a scraped Profile's description can.
 *
 * `name` sanitising to empty is not special-cased: `eventInputSchema`'s `nonBlankString`
 * rejects it, naming the field, exactly as a Source stating a blank one always was. `location`
 * is optional, so sanitising it to empty drops the field rather than rejecting the whole Event
 * for one nobody required. `attendees` is left alone: it is matched to a Company Profile's
 * `name_key` by exact, case- and whitespace-insensitive comparison, the same reason
 * `persistProfiles` leaves a Profile's own `name` alone.
 *
 * `name` also has a trailing date or time `stripTrailingDateTime` may have leaked into it
 * stripped, per Ticket #482 — a parser stating "A Priority Queue Became the Backbone of Meta's
 * AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM" when `startDate` and `startTime` already hold
 * that date and time apart from the title — and then `cleanEventTitle`'s own prefix and suffix
 * removed, per Ticket #494: the Luma calendar `luma-frontier-tower-sf` states its own titles as
 * "Venue Placeholder – Spaceship (Jan 9) – Lifespan.io Longevity Biotech Pitch Day - Members
 * Only - Members Only".
 */
function sanitizeEventInput(event: EventInput): EventInput {
  const location =
    event.location === undefined ? undefined : plainVisibleText(event.location);

  return {
    ...event,
    name: cleanEventTitle(stripTrailingDateTime(plainVisibleText(event.name))),
    location: location === "" ? undefined : location,
  };
}

export async function persistEvents(
  db: Database,
  {
    source,
    events: candidates,
  }: { source: string; events: Iterable<EventInput> },
): Promise<EventIngestReport> {
  const sourceName = sourceSchema.parse(source);
  const isLuma = isLumaSource(sourceName);

  const accepted: EventInput[] = [];
  const rejections: IngestRejection[] = [];

  for (const candidate of candidates) {
    const parsed = eventInputSchema.safeParse(sanitizeEventInput(candidate));

    if (parsed.success) {
      accepted.push(parsed.data);
    } else {
      // A failed safeParse always carries at least one issue.
      const issue = parsed.error.issues[0]!;
      rejections.push({
        field: issueField(issue),
        reason: issue.message,
        // The candidate as the Source gave it, not the sanitised copy. See `persistProfiles`.
        raw: candidate,
      });
    }
  }

  const counts = await db.transaction(async (tx) => {
    let inserted = 0;
    let updated = 0;
    let attendances = 0;

    // One statement per Event, as in `persistProfiles`: two records in one batch can share a
    // key, and a single multi-row `on conflict do update` may not touch a row twice.
    for (const event of accepted) {
      const [written] = await tx
        .insert(events)
        .values({
          source: sourceName,
          externalId: event.externalId,
          name: event.name,
          startDate: event.startDate,
          startTime: event.startTime ?? null,
          endDate: event.endDate ?? null,
          location: event.location ?? null,
          url: event.url,
        })
        .onConflictDoUpdate({
          target: [events.source, events.externalId],
          set: {
            name: sql`excluded.name`,
            startDate: sql`excluded.start_date`,
            startTime: sql`excluded.start_time`,
            endDate: sql`excluded.end_date`,
            location: sql`excluded.location`,
            url: sql`excluded.url`,
          },
        })
        // Postgres's own answer to "was this row new?". See `persistProfiles`.
        .returning({ id: events.id, inserted: sql<boolean>`(xmax = 0)` });

      // The upsert either returns its row or raises.
      const eventId = written!.id;

      if (written!.inserted) {
        inserted += 1;
      } else {
        updated += 1;
      }

      await tx
        .delete(eventAttendances)
        .where(eq(eventAttendances.eventId, eventId));

      if (event.attendees.length === 0) {
        continue;
      }

      const matchedProfileIds = new Set<string>();

      for (const attendee of new Set(event.attendees)) {
        const stated = await tx
          .select({ id: profiles.id })
          .from(profiles)
          .where(
            sql`${profiles.nameKey} = ${nameKeyOf(sql`${attendee}::text`)}`,
          );

        const reduced = isLuma ? reduceLumaOrganizerName(attendee) : null;

        const matches =
          stated.length > 0 || reduced === null
            ? stated
            : await tx
                .select({ id: profiles.id })
                .from(profiles)
                .where(
                  sql`${profiles.nameKey} = ${nameKeyOf(sql`${reduced}::text`)}`,
                );

        for (const match of matches) {
          matchedProfileIds.add(match.id);
        }
      }

      if (matchedProfileIds.size === 0) {
        continue;
      }

      const linked = await tx
        .insert(eventAttendances)
        .values(
          [...matchedProfileIds].map((profileId) => ({ eventId, profileId })),
        )
        .onConflictDoNothing()
        .returning({ profileId: eventAttendances.profileId });

      attendances += linked.length;
    }

    return { inserted, updated, attendances };
  });

  return {
    inserted: counts.inserted,
    updated: counts.updated,
    rejected: rejections.length,
    rejections,
    attendances: counts.attendances,
  };
}

/**
 * The query `GET /api/events` accepts. Past Events are left out by default; `include=past` is
 * the one way to ask for them, and anything else is refused by name rather than ignored.
 */
export const diaryQuerySchema = z.object({
  include: z.enum(["past"], { error: "must be 'past'" }).optional(),
});

/** Today's date in the Diary's time zone, as `YYYY-MM-DD`. `now` is injectable for tests. */
export function diaryToday(now: Date = new Date()): string {
  // `en-CA` is the locale whose short date is already ISO 8601's `YYYY-MM-DD`.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BAY_AREA_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * An Event as the Diary shows it. `important` and `keptCompanies` are part of the query's
 * answer, not something a page works out: an Event is important exactly when a Company Profile
 * the reader has Kept is stated to attend it.
 */
export type DiaryEvent = {
  id: string;
  name: string;
  startDate: string;
  /** The stated start, `HH:MM` in the Event's own local time. Null where none was stated. */
  startTime: string | null;
  endDate: string | null;
  location: string | null;
  url: string;
  important: boolean;
  /** The Kept companies attending, by name, alphabetically. Empty when `important` is false. */
  keptCompanies: string[];
  /**
   * How this Event relates to the reader's Watchlist, per Ticket #457 and
   * `lib/diary/relevance.ts`: `confirmed` exactly when `important` is true, and otherwise
   * `possible`, `loose` or `none`, strongest first. Computed fresh on every read and stored
   * nowhere.
   */
  relevance: RelevanceTier;
  /** Which companies `relevance` is about, and by what evidence. Empty exactly when `relevance`
   * is `none`. */
  matchedCompanies: readonly RelevanceMatch[];
  /**
   * True when `coalesce(endDate, startDate)` is before `today` — the same boundary the
   * upcoming view has always used. Always false where `readDiary` is called without
   * `includePast`.
   */
  past: boolean;
};

/**
 * Whether `location` states no venue, by the same rule `isOnlineEventLocation` reads in
 * `lib/location/bay-area.ts`: trimmed and lower-cased equal to "online".
 */
export const isOnlineLocation = sql`lower(regexp_replace(${events.location}, '^[[:space:]]+|[[:space:]]+$', '', 'g')) = 'online'`;

/**
 * Whether any comma-separated field of an Event's `location` is one of `areaCities`, by the
 * same split-trim-fold rule `eventCitiesOf` reads in `lib/location/bay-area.ts`:
 * `string_to_array` splits on commas the way `.split(",")` does there, and each field is then
 * trimmed and lower-cased the same way `eventCitiesOf` folds every field. `db/events.test.ts`
 * holds this and `eventCitiesOf` to the same answers, the way `db/deck-ranking.test.ts` does
 * for `cityOf`.
 */
export const matchesAreaCity = (areaCities: readonly string[]) =>
  sql`exists (select 1 from unnest(string_to_array(${events.location}, ',')) as field where ${inArray(sql`lower(regexp_replace(field, '^[[:space:]]+|[[:space:]]+$', '', 'g'))`, [...areaCities])})`;

/**
 * Titles the Diary leaves out unless a Kept Company Profile attends — Techmeme states no
 * `location` for either, so the area filter never catches them on its own. Each pattern is
 * matched case-insensitively against an Event's `name`, in Postgres (`~*`) as well as in the
 * unit test below, so the syntax has to mean the same thing in both: no `\b`, which Postgres's
 * own regex engine reads as a literal backspace character rather than a word boundary.
 */
export const DIARY_EXCLUDED_TITLE_PATTERNS: readonly RegExp[] = [
  // Earnings calls: Techmeme titles every one "Earnings: TICKER, TICKER, ...".
  /^Earnings:/i,
  // Public-company product keynotes: Apple's, Snap's and the like, each titled with "media
  // event" as its own two words rather than as part of a longer one such as "multimedia event".
  /(^|[^a-z])media event([^a-z]|$)/i,
];

/** Whether an Event's `name` matches any of `DIARY_EXCLUDED_TITLE_PATTERNS`, in Postgres. */
export const excludedByTitle = or(
  ...DIARY_EXCLUDED_TITLE_PATTERNS.map(
    (pattern) => sql`${events.name} ~* ${pattern.source}`,
  ),
)!;

/**
 * The area the Diary filters by for a User who has stated none. Not a statement by that User —
 * `user_profiles.area` is null for them — but the Diary's own answer to "near where?", which it
 * has to have one of: an unfiltered Diary is every startup event on earth, which is less useful
 * than a wrong guess and much less useful than this one, since CLAUDE.md's whole product is Bay
 * Area companies. The Deck makes the opposite choice for the opposite reason; see `readDiary`.
 */
export const DIARY_DEFAULT_AREA: Area = BAY_AREA;

/**
 * How many past Events `readDiary` returns with `includePast`. The Ticket's own choice: about
 * a fortnight of Events at the current rate, which answers "what did I just miss" without
 * returning the whole archive.
 *
 * A limit on rows, applied in Postgres, and so a ceiling rather than a count: the past group is
 * then collapsed to one entry per Event (docs/adr/0033), so thirty Listings of twenty-eight
 * Events read as twenty-eight. Paging is the alternative and the Diary has none; "about a
 * fortnight" survives either reading.
 */
export const DIARY_PAST_LIMIT = 30;

/**
 * A `time` column as the Diary hands it out: `HH:MM`, dropping the seconds Postgres always
 * sends back even for a value written as `17:00`. Trimmed here rather than in a route or a
 * page, so there is one answer to "what shape is a start time" and every reader gets it — the
 * same shape `eventInputSchema.startTime` accepts on the way in.
 */
/**
 * The Company Profile an Attendance is *against*, read under its own alias so that the swiped
 * row stays `profiles` and `isNewestDecisionForCompany` — written against that table — keeps
 * meaning what it means. See `keptAttendees` in `readDiary`.
 *
 * `ATTENDEE` is the alias as a `from` clause writes it. Drizzle renders an alias's columns
 * correctly inside a raw `sql` template but renders the alias on its own as just the name, with
 * no table before it, so the clause is spelled out here from the one constant rather than twice
 * by hand.
 */
const ATTENDEE_ALIAS = "kept_attendee";
const attendee = alias(profiles, ATTENDEE_ALIAS);
const ATTENDEE = sql.raw(`"${ATTENDEE_ALIAS}"`);

/**
 * `events.id`, spelled out as the table-qualified text Postgres would otherwise have to infer,
 * for any correlated subquery that also joins `profiles` — which has an `id` column of its own.
 * Drizzle only qualifies `${events.id}` with the table name once a query's raw `sql` chunks
 * reference the same underlying table more than one way (an alias and the bare table, say, as
 * `keptAttendees` above does); a subquery that joins a bare, single `profiles` and nothing else
 * sees `${events.id}` rendered as the bare column `"id"` — indistinguishable, inside that
 * subquery's own scope, from the `profiles.id` it just joined. Postgres resolves the collision
 * to the nearer, wrong table rather than raising an ambiguity error, so the correlation silently
 * breaks instead of failing loudly. `allAttendees` below is exactly that shape, so it reads this
 * constant rather than `${events.id}` directly.
 */
const EVENTS_ID = sql.raw(`"events"."id"`);

const hoursAndMinutes = (time: string | null): string | null =>
  time === null ? null : time.slice(0, 5);

/**
 * Every Attendance stated at the Event on the current row, Kept or not. Not shown anywhere: it
 * is the tie-break `preferredListing` reads when an Event's Listings hold no Luma page between
 * them, so the Listing a reader is shown is the one this product can say most about. See
 * docs/adr/0033.
 *
 * Exported for `db/coverage.ts`, which groups the same rows and so has to choose the same
 * Listing of each Event; a second expression for the same count is a second chance to disagree.
 */
export const attendanceCount = sql<number>`(select count(*) from ${eventAttendances} where ${eventAttendances.eventId} = ${events.id})`;

/**
 * One Event per group of Listings, in the order the rows arrived.
 *
 * The Listings of an Event are the `events` rows docs/adr/0033's identity rules join: the same
 * canonical page, or the same start with a compatible title and the same venue. Each group is
 * shown as one entry — the preferred Listing, with a blank field filled from a sibling Listing,
 * exactly as a dealt card fills from its Company Siblings — and `shown` turns that into whatever
 * shape the reader wants.
 *
 * The collapse is over the rows the query returned and no others, which is what keeps the entry
 * a reader sees one that passed the Diary's own area and title filters. A Listing those filters
 * left out is not a Listing of the Event in this Diary.
 *
 * Order is Postgres's. The entries come back in the position of the Listing each group is shown
 * as, rather than being re-sorted here: the shown `start_date` and `name` are that Listing's own,
 * so the result is in the same `order by` the statement asked for, without this file having to
 * reproduce the database's collation in TypeScript.
 */
function collapseListings<Row extends ShownEventListing, Shown>(
  rows: readonly Row[],
  shown: (event: Row, listings: readonly Row[]) => Shown,
): Shown[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const entries = new Map<string, Shown>();

  for (const group of resolveEvents(rows).groups) {
    // Every id in a group came from `rows`, so every lookup answers.
    const listings = group.map((id) => byId.get(id)!);
    const event = collapseEventGroup(listings);
    entries.set(event.id, shown(event, listings));
  }

  return rows.flatMap((row) => entries.get(row.id) ?? []);
}

/**
 * `RELEVANCE_TIERS`' strongest-first order, as a lookup a comparator can subtract: lower ranks
 * sort first. `shown` below is the one place that reads it, to break a tie between two Events
 * that share a start.
 */
const RELEVANCE_TIER_RANK: Record<RelevanceTier, number> = Object.fromEntries(
  RELEVANCE_TIERS.map((tier, index) => [tier, index]),
) as Record<RelevanceTier, number>;

/**
 * The Events in the reader's area, with past ones left out unless asked for. An Event is past
 * once its last day is before `today`, so a three-day conference stays in the Diary until it
 * is over; every `DiaryEvent` carries that same boundary back as `past`.
 *
 * **One entry per Event, not per row.** An Event two Sources both listed — or one Source listed
 * twice under two URLs, which Cerebral Valley's list does — is several `events` rows, because
 * ingest is idempotent on `(source, external_id)` and nothing merges rows (docs/adr/0008). The
 * rows of one Event are its **Listings**, joined by `resolveEvents` in
 * `lib/ingest/event-identity.ts`, and the Diary shows each group once: see `collapseListings`
 * below and docs/adr/0033, which is the decision the `LUMA_CALENDARS` comment deferred.
 *
 * Without `includePast`, the result is every upcoming Event, soonest first, exactly as before.
 * With `includePast`, the result is two groups in one list: first at most
 * `DIARY_PAST_LIMIT` past Events, newest first — by `coalesce(endDate, startDate)` descending,
 * then `startDate` descending, `name` and `id` — and then every upcoming Event, in the same
 * order and with the same filters as without `includePast`. Both groups obey the same area
 * filter and title relevance rule below; the limit applies to the past group only, since the
 * Ticket does not ask for one on the upcoming view.
 *
 * Every signed-in User reads the same Events: they are Catalogue, per docs/adr/0019. What
 * differs between two Users reading the same Diary is which of those Events is `important`,
 * since that is decided by their own Keeps — and, where a company has more than one Company
 * Profile, by their newest decision about it, siblings included, the same rule the Watchlist and
 * the News page apply. See `keptAttendees` below and docs/adr/0024.
 *
 * "Their area" is `userProfiles.area` where the User stated one, and `DIARY_DEFAULT_AREA` where
 * they did not, so a User who has stated nothing gets a Bay Area Diary rather than a worldwide
 * one. That fallback is the Diary's own product decision and is written here, by name, on
 * purpose: it used to arrive by reading `EMPTY_USER_PROFILE`, whose `area` was "Bay Area", which
 * meant one constant was quietly answering two opposite questions. The Deck wants a User who
 * stated nothing to rank by nothing; the Diary wants them filtered to the Bay Area anyway. Both
 * are right, and they cannot be the same value, so only one of them gets to be the default
 * nobody chose — and it is this one, where the asymmetry is explained.
 *
 * An Event is kept when its `location` is null, when it is Online by `isOnlineEventLocation`'s
 * rule, or when any comma-separated field of it — read by `eventCitiesOf` — is a city
 * `citiesInArea` lists for the area; it is filtered out only when none of those hold. A
 * `location` of null is always kept, per the Ticket, since a Source that states no location is
 * not a Source that stated a distant one, and Online is read the same way: it states no venue,
 * not a venue far away. There is no third case: `area` is one of `AREA_VALUES` or null, every
 * member of that list has cities, and null is answered by `DIARY_DEFAULT_AREA` above, so the
 * area filter is always applied. It used to be skippable, because free text that named no
 * known area produced an empty list and so filtered nothing — which is how stating
 * "San Francisco" bought a worldwide Diary. See Ticket #375.
 *
 * This is deliberately unlike `db/deck.ts`, which ranks a Company Profile by area rather than
 * hiding it: see docs/adr/0011. An unranked Company Profile is still worth a swipe; an Event on
 * another continent is not something the reader can do anything about, so the Diary filters
 * instead.
 *
 * An Event that survives the area filter is left out anyway when its `name` matches
 * `DIARY_EXCLUDED_TITLE_PATTERNS` — today, an earnings call or a public-company media event.
 * The one exception is attendance: an excluded Event is shown, and marked important as any
 * Kept Event is, once a Company Profile the reader has Kept is stated to attend it. Attendance
 * can therefore bring an excluded Event back, but it still never hides one of its own accord —
 * a Kept company's absence is never, by itself, a reason an Event disappears.
 *
 * The reader is written into the swipe join as well as being carried by RLS underneath — see
 * CLAUDE.md on RLS as a backstop, never the only control. There is no owner to write into the
 * `where` clause any more, and the attendance join no longer carries one either: both ends of
 * an Attendance are Catalogue.
 */
export async function readDiary(
  db: Database,
  {
    userId,
    today,
    includePast = false,
  }: { userId: string; today: string; includePast?: boolean },
): Promise<DiaryEvent[]> {
  /**
   * The reader's Kept Company Profiles that attend the Event on the current row. "Kept" here
   * means the same thing it means on the Watchlist and the News page: a `keep` swipe, and it is
   * the reader's newest decision about the company, siblings included. That second half is
   * `isNewestDecisionForCompany` from `db/deck.ts`, reused rather than re-written, so a Pass
   * recorded after this Event's attendee was Kept supersedes it here exactly as it does there.
   *
   * It reads `profiles` twice, which docs/adr/0031 is what forced: the *attending* row must not
   * be Archived, and the *swiped* row may well be. A reader who Kept a company under the Sibling
   * that has since been archived has still Kept the company, so the Event its live Sibling
   * attends is still important to them and is still named by that live Sibling — the same rule
   * the Watchlist applies through `keptSiblingRank`. So the swipe hangs off `profiles`, where
   * `isNewestDecisionForCompany` expects it, the Attendance hangs off `attendee`, and
   * `sameCompany` is what ties the two together.
   *
   * What that decides, between them: an Attendance whose attending Company Profiles are all
   * Archived marks no Event important and names no company, and an Archived Sibling never
   * appears in `keptCompanies` beside its live one. Nothing is deleted — the
   * `event_attendances` rows stay — and an Event is still shown whether anybody Kept an
   * attendee or not.
   */
  const keptAttendees = (selection: SQL) =>
    sql`select ${selection} from ${eventAttendances} inner join ${profiles} ${ATTENDEE} on ${attendee.id} = ${eventAttendances.profileId} inner join ${profiles} on ${sameCompany(attendee)} inner join ${swipes} on ${swipes.profileId} = ${profiles.id} where ${eventAttendances.eventId} = ${events.id} and ${swipes.userId} = ${userId} and ${swipes.decision} = 'keep' and ${rowNotArchived(attendee)} and ${isNewestDecisionForCompany(db, userId)}`;

  /**
   * Every Company Profile with a stored Attendance at the Event on the current row, Kept or
   * not, excluding only an Archived one — the Loose tier's own set, per Ticket #457. A single
   * `select distinct` rather than a second `profiles` alias: unlike `keptAttendees`, nothing
   * here joins back to `swipes` or to a Sibling, so one join to `profiles` is the whole of it.
   *
   * `json_agg` over a derived table rather than two parallel arrays, so a reader's name and
   * Sector stay paired through the collapse across Listings below — two arrays sorted
   * independently could not be zipped back together once de-duplicated.
   */
  const allAttendees = sql<
    { name: string; sector: string }[]
  >`coalesce((select json_agg(t) from (select distinct ${profiles.name} as name, ${profiles.sector} as sector from ${eventAttendances} inner join ${profiles} on ${profiles.id} = ${eventAttendances.profileId} where ${eventAttendances.eventId} = ${EVENTS_ID} and ${notArchived}) t), '[]'::json)`;

  const userProfile = await readUserProfile(db, userId);
  const areaCities = citiesInArea(userProfile.area ?? DIARY_DEFAULT_AREA);

  /**
   * The reader's Kept companies, Siblings collapsed exactly as the Watchlist shows them
   * (`readKeptProfiles`), reduced to what the Possible and Loose tiers need: the name a title or
   * a link might state, the website host a link might state, and the Sector the Loose tier
   * reads. Read once for the whole Diary rather than once per Event — the thing the
   * Catalogue-scale test in `db/events-scale.test.ts` holds this to — and matched against every
   * Event in memory by `classifyEventRelevance`.
   */
  const keptCompanies: RelevanceKeptCompany[] = (
    await readKeptProfiles(db, userId)
  ).map((profile) => ({
    name: profile.name,
    nameKey: nameKeyOfText(profile.name),
    distinctiveNameWords: distinctiveNameWordsOf(profile.name),
    websiteHost: normaliseWebsiteHost(profile.website),
    sector: profile.sector as Sector,
  }));

  // No "and skip the filter if the list is empty" branch any more: `areaCities` is the cities of
  // an area from `AREA_VALUES`, every one of which has some, so the filter always applies. See
  // the doc comment above, and `lib/location/bay-area.test.ts` for the test that holds a future
  // area to having cities here.
  const sharedFilters = and(
    or(isNull(events.location), isOnlineLocation, matchesAreaCity(areaCities)),
    or(sql`not (${excludedByTitle})`, sql`exists (${keptAttendees(sql`1`)})`),
  );

  const coalescedEnd = sql`coalesce(${events.endDate}, ${events.startDate})`;

  const columns = {
    id: events.id,
    // Three columns a reader never sees, selected because the identity rules read them: the
    // Source, its own identifier for the Event, and how many Attendances this Listing holds.
    // See `collapseListings` and docs/adr/0033.
    source: events.source,
    externalId: events.externalId,
    attendances: attendanceCount.mapWith(Number),
    name: events.name,
    startDate: events.startDate,
    startTime: events.startTime,
    endDate: events.endDate,
    location: events.location,
    url: events.url,
    important: sql<boolean>`exists (${keptAttendees(sql`1`)})`,
    // `distinct` because a company two Sources both found is two Company Profiles sharing one
    // `company_id` (docs/adr/0008 and docs/adr/0028), and the Diary should name it once. They
    // can carry two spellings of the name, so this names the company as each Source stated it
    // rather than picking one; `keptAttendees` is collapsed by `isNewestDecisionForCompany`,
    // which reads `company_id`.
    keptCompanies: sql<
      string[]
    >`array(${keptAttendees(sql`distinct ${attendee.name}`)} order by 1)`,
    // The Loose tier's own set — see `allAttendees` above. Not shown directly: `relevance` and
    // `matchedCompanies` below are what a reader sees.
    attendees: allAttendees,
  };

  const upcoming = db
    .select(columns)
    .from(events)
    .where(and(sql`${coalescedEnd} >= ${today}::date`, sharedFilters))
    .orderBy(asc(events.startDate), asc(events.name), asc(events.id));

  type DiaryRow = Awaited<typeof upcoming>[number];

  /**
   * One entry per Event rather than per row, per docs/adr/0033: an Event two Sources listed, or
   * one Source listed twice under two URLs, is one entry here.
   *
   * `important` holds of the Event where it holds of any of its Listings — a Kept company stated
   * to attend by one Source is attending — and the Kept companies are the union of every
   * Listing's. Each Listing's names were already de-duplicated by Company and ordered inside
   * Postgres by `keptAttendees`, which stays the authority for the common group of one; a union
   * across several Listings is de-duplicated and ordered here, since two lists Postgres sorted
   * cannot be merged without a comparator.
   *
   * Re-sorted once collapsed, to insert the tie-break Postgres could not make itself: `relevance`
   * is computed in this file, after the rows it would need to order by have already come back,
   * so the SQL `orderBy` above can see a start date and a name but never a tier. The comparator
   * below reproduces that same `orderBy` — soonest first for the upcoming group, or newest-ending
   * first for the past one, exactly as the two queries' own `orderBy` clauses state it — and
   * inserts `relevance` between the start and the name, so two Events sharing a start are shown
   * stronger tier first, per Ticket #457's Acceptance Criteria. A later start, or an earlier one,
   * is untouched: the tier only ever breaks a tie that SQL left for `name`/`id` to break.
   */
  const shown = (rows: readonly DiaryRow[], past: boolean): DiaryEvent[] =>
    collapseListings(rows, (event, listings) => {
      const keptCompaniesAttending =
        listings.length === 1
          ? listings[0]!.keptCompanies
          : [
              ...new Set(listings.flatMap((listing) => listing.keptCompanies)),
            ].sort((first, second) => first.localeCompare(second));

      // De-duplicated by name across Listings, the same reason `keptCompaniesAttending` is: two
      // Sources listing one Event each state their own Attendances, and a reader is shown the
      // Event once. A name two Listings both state is one attendee, kept the first time it is
      // seen — its Sector does not vary by which Listing stated the Attendance.
      const attendeesAttending = [
        ...new Map(
          listings
            .flatMap((listing) => listing.attendees)
            .map((attendee) => [attendee.name, attendee] as const),
        ).values(),
      ].map((attendee) => ({ ...attendee, sector: attendee.sector as Sector }));

      const relevanceEvent: RelevanceEvent = {
        name: event.name,
        url: event.url,
        location: event.location,
        keptAttendees: keptCompaniesAttending,
        attendees: attendeesAttending,
      };

      const relevance = classifyEventRelevance(
        relevanceEvent,
        keptCompanies,
        userProfile,
      );

      return {
        id: event.id,
        name: event.name,
        startDate: event.startDate,
        startTime: hoursAndMinutes(event.startTime),
        endDate: event.endDate,
        location: event.location,
        url: event.url,
        important: listings.some((listing) => listing.important),
        keptCompanies: keptCompaniesAttending,
        relevance: relevance.tier,
        matchedCompanies: relevance.matched,
        past,
      };
    }).sort((first, second) => {
      const coalescedEndOf = (diaryEvent: DiaryEvent) =>
        diaryEvent.endDate ?? diaryEvent.startDate;
      const byStart = past
        ? coalescedEndOf(second).localeCompare(coalescedEndOf(first)) ||
          second.startDate.localeCompare(first.startDate)
        : first.startDate.localeCompare(second.startDate);
      return (
        byStart ||
        RELEVANCE_TIER_RANK[first.relevance] -
          RELEVANCE_TIER_RANK[second.relevance] ||
        first.name.localeCompare(second.name) ||
        first.id.localeCompare(second.id)
      );
    });

  if (!includePast) {
    return shown(await upcoming, false);
  }

  const past = await db
    .select(columns)
    .from(events)
    .where(and(sql`${coalescedEnd} < ${today}::date`, sharedFilters))
    .orderBy(
      desc(coalescedEnd),
      desc(events.startDate),
      asc(events.name),
      asc(events.id),
    )
    .limit(DIARY_PAST_LIMIT);

  // Each half collapsed on its own, because they are two lists with two orders and two meanings
  // rather than one list of rows. Two Listings that disagree about the day can therefore straddle
  // the boundary and be shown in both halves — which is the honest reading of two Sources
  // disagreeing about when an Event is: the reader is told both days, under the heading each
  // belongs to, rather than one of them being dropped by whichever Listing won the preference.
  return [...shown(past, true), ...shown(await upcoming, false)];
}

/**
 * How many companies the reader currently Keeps — the same set `readDiary` passes to
 * `classifyEventRelevance` as `keptCompanies`: `readKeptProfiles`' Siblings-collapsed,
 * newest-decision, Archived-excluded count. A separate function rather than a second field on
 * `readDiary`'s return type per Ticket #470, since #459's tests call that type and shape.
 *
 * Independent of how many Events match anything and of `include=past`: it answers "how many
 * companies has this reader Kept", not "how many of them this Diary found a match for", which
 * is what lets `GET /api/events` tell the Diary page the empty state it should show even when
 * every Event classifies as `none`.
 */
export async function readKeptCount(
  db: Database,
  userId: string,
): Promise<number> {
  return (await readKeptProfiles(db, userId)).length;
}

/** An Event as the Watchlist card's Events tab shows it: no `important` or `keptCompanies`,
 * since every Event here is already this one company's own. */
export type ProfileEvent = {
  readonly id: string;
  readonly name: string;
  readonly startDate: string;
  /** The stated start, `HH:MM` in the Event's own local time. Null where none was stated. */
  readonly startTime: string | null;
  readonly endDate: string | null;
  readonly location: string | null;
  readonly url: string;
};

/** A Sibling of the requested Company Profile, for `readEventsForProfile` below. Its own
 * alias, distinct from `sibling` in `db/deck.ts` and from `attendee` above, since none of
 * those run inside this query. */
const eventSibling = alias(profiles, "event_sibling");

/**
 * The upcoming Events this company has an Attendance at, across every Sibling, soonest first,
 * with past ones left out the same way `readDiary` leaves them out: an Event is past once its
 * last day (or its first, where it states no end) is before `today`.
 *
 * Unlike `readDiary`, not filtered by area: the Watchlist card is about this one company's own
 * Events, never the reader's Diary, so an Event outside the reader's area still belongs here
 * if this company attends it. Not Keep-gated either — Events are Catalogue, the same for
 * every signed-in reader, per docs/adr/0019.
 *
 * Siblings are read through `sameCompany`/`companyPartition` (`db/deck.ts`), the same join
 * `readOpenRoles` (`db/open-roles.ts`) reads them through: `profiles`, filtered to the
 * requested row, is joined to a Sibling alias on `sameCompany`, and the Attendance join sits on
 * that Sibling's own id rather than on the requested Profile's. That join is the point now that
 * identity lives on `company_id` rather than on `name_key` (docs/adr/0028): a Sibling a Source
 * spelled differently, like "Cambio AI" beside "Cambio", is read here too. `persistEvents` still
 * matches an attendee string to `name_key` on write, which is a different question and stays out
 * of scope.
 *
 * `selectDistinct` because that join can now reach the same Event through more than one
 * Sibling's Attendance — a company two Siblings both attend is one Attendance set, not two —
 * and every selected column, `attendanceCount`'s subquery included, agrees across those rows for
 * the same Event, so the duplicate collapses for free. What is left after that is one row per
 * Listing, which is what `collapseListings` below groups into one entry per Event, the same way
 * and by the same rules `readDiary` does: a company two Sources both state at one evening is at
 * one evening, and the tab said so twice until docs/adr/0033.
 *
 * Answers with nothing for an Archived Company Profile, which is what hiding one from the app
 * means, and leaves out an Attendance whose attending Sibling is Archived — `rowNotArchived` on
 * that Sibling, the pair `readOpenRoles` applies for the same reason. A company that still has a
 * live Sibling still shows the Events that Sibling attends. See docs/adr/0031.
 */
export async function readEventsForProfile(
  db: Database,
  { profileId, today }: { profileId: string; today: string },
): Promise<ProfileEvent[]> {
  const rows = await db
    .selectDistinct({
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
    })
    .from(profiles)
    .innerJoin(eventSibling, sameCompany(eventSibling))
    .innerJoin(
      eventAttendances,
      eq(eventAttendances.profileId, eventSibling.id),
    )
    .innerJoin(events, eq(events.id, eventAttendances.eventId))
    .where(
      and(
        eq(profiles.id, profileId),
        notArchived,
        rowNotArchived(eventSibling),
        sql`coalesce(${events.endDate}, ${events.startDate}) >= ${today}::date`,
      ),
    )
    .orderBy(asc(events.startDate), asc(events.name), asc(events.id));

  return collapseListings(rows, (event) => ({
    id: event.id,
    name: event.name,
    startDate: event.startDate,
    startTime: hoursAndMinutes(event.startTime),
    endDate: event.endDate,
    location: event.location,
    url: event.url,
  }));
}

/**
 * Every Company Profile as host matching needs it: its name, its `name_key`, and its website
 * reduced to a host. Read once per run and matched in memory, because the alternative is a
 * query per host of per Event page.
 *
 * The reduction is `normaliseWebsiteHost` in `lib/ingest/luma-event-hosts.ts` rather than SQL,
 * deliberately: the other half of the comparison is a website a luma.com host typed into a
 * profile box, which only TypeScript ever sees, and two halves normalised by two expressions is
 * two chances to disagree. That function is held to the same answers as the SQL expression
 * `readCatalogueHealth` in `db/coverage.ts` reduces a website with, so the Catalogue is still
 * described one way.
 *
 * Reads `profiles` and nothing else, so it runs as `rolodeck_ingest` (docs/adr/0013). Retired
 * Sources were deliberately included while a Retired Source's row still showed on a Watchlist:
 * the reader Kept that company, and an Event it was hosting was worth showing them.
 *
 * `notArchived` ends that, and ends it for Retired Sources too, since migration
 * `0023_archive_companies` archived every one of their rows. An Archived Company Profile is
 * hidden from the Diary, so an Attendance written against one would name a company no reader
 * can see — work spent to say nothing. The Attendances already written stay: nothing here
 * deletes, and `persistEvents` replaces an Event's Attendance rather than pruning the table.
 * A company with a live Sibling is still matched, under that Sibling. See docs/adr/0031, which
 * amends docs/adr/0025 on this point.
 */
export async function readHostMatchProfiles(
  db: Database,
): Promise<HostMatchProfile[]> {
  const rows = await db
    .select({
      name: profiles.name,
      nameKey: profiles.nameKey,
      website: profiles.website,
    })
    .from(profiles)
    .where(notArchived);

  return rows.map((row) => ({
    name: row.name,
    // `name_key` is generated from a `not null` name, so Postgres never answers null here. The
    // column is typed nullable because drizzle describes a generated column that way, not
    // because a row could lack one; `nameKeyOfText` is the same expression, so the fallback is
    // the value rather than a stand-in for it.
    nameKey: row.nameKey ?? nameKeyOfText(row.name),
    websiteHost: normaliseWebsiteHost(row.website),
  }));
}
