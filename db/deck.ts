import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";

import { citiesInArea } from "../lib/location/bay-area";
import { notArchived } from "./archived";
import type { Database } from "./connection";
import {
  EMPTY_HIRING_SUMMARY,
  readHiringSummary,
  type HiringSummary,
} from "./open-roles";
import {
  STATED_STAGE_VALUES,
  type CompanyLinks,
  type Founder,
} from "./profile-input";
import type { NullableField, ProfileProvenance } from "./provenance";
import { fromLiveSource } from "./retired-sources";
import { profiles, swipes, type Profile, type SwipeDecision } from "./schema";
import {
  EMPTY_USER_PROFILE,
  readSavedUserProfile,
  type UserProfile,
} from "./user-profile";

/** The Deck's page size when a request does not ask for one, and the most it may ask for. */
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;

/**
 * What each stated preference a Company Profile matches adds to its score, and so to how early
 * the Deck deals it. The one place the weights live. Powers of two, so no two different sets of
 * matches ever tie: a Sector match outranks a Stage and an area match together. A Company
 * Profile matching nothing scores 0 and is still dealt, last. See docs/adr/0011.
 */
export const DECK_RANK_WEIGHTS = { sector: 4, stage: 2, area: 1 } as const;

const MAX_DECK_SCORE =
  DECK_RANK_WEIGHTS.sector + DECK_RANK_WEIGHTS.stage + DECK_RANK_WEIGHTS.area;

/**
 * Where a page of the Deck resumes: the whole of the order the last Profile dealt was in. The
 * Deck is ordered by score, then newest first, and neither is unique, so the id goes in the
 * cursor as the final tiebreak. Every column of the order has to be here — leave the score out
 * and a page would resume from the right age at the wrong rank, repeating some Profiles and
 * never dealing others.
 */
export type DeckCursor = { score: number; createdAt: Date; id: string };

const CURSOR_SEPARATOR = " ";

/**
 * The cursor is opaque to the client on purpose: base64 says "this is ours, hand it back
 * unchanged" rather than inviting a caller to build one, and `decodeCursor` treats whatever
 * comes back as hostile anyway.
 */
export function encodeCursor(cursor: DeckCursor): string {
  return Buffer.from(
    [cursor.score, cursor.createdAt.toISOString(), cursor.id].join(
      CURSOR_SEPARATOR,
    ),
    "utf8",
  ).toString("base64url");
}

// `z.guid()` rather than `z.uuid()`: Postgres's `uuid` type accepts any 128 bits laid out as
// hex, and a boundary that is stricter than the column it guards would reject an id the
// database itself is perfectly happy to hold.
const cursorPartsSchema = z.tuple([
  z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().max(MAX_DECK_SCORE)),
  z.iso.datetime(),
  z.guid(),
]);

/** The cursor a request sent back, or null if it is not one this endpoint could have issued. */
export function decodeCursor(raw: string): DeckCursor | null {
  // Base64 decoding is lenient — it drops characters it does not recognise rather than
  // failing — so the parse below, not the decode, is what rejects a made-up cursor.
  const parts = cursorPartsSchema.safeParse(
    Buffer.from(raw, "base64url").toString("utf8").split(CURSOR_SEPARATOR),
  );

  if (!parts.success) {
    return null;
  }

  return {
    score: parts.data[0],
    createdAt: new Date(parts.data[1]),
    id: parts.data[2],
  };
}

/**
 * The `filter` param of `GET /api/profiles`, checked on its own and before paging is
 * considered at all: a caller asking for `filter=kept` gets the Watchlist regardless of
 * what `limit` or `cursor` it also sent, since the Watchlist ignores both — see
 * `readKeptProfiles`.
 */
export const filterQuerySchema = z.object({
  filter: z.enum(["kept"], { error: "must be 'kept'" }).optional(),
});

/**
 * `limit` and `cursor`, the Deck's own paging params — parsed only once a request is known
 * not to be `filter=kept`, so a Watchlist caller is never 422'd over paging it does not use.
 * `limit` is clamped by rejection rather than by silently capping, so a caller asking for 500
 * Profiles is told no instead of quietly getting 50.
 */
export const pagingQuerySchema = z.object({
  limit: z.coerce
    .number({ error: "must be a number" })
    .int("must be a whole number of Profiles")
    .min(1, "must be at least 1")
    .max(MAX_PAGE_SIZE, `must not be more than ${MAX_PAGE_SIZE}`)
    .default(DEFAULT_PAGE_SIZE),
  cursor: z
    .string()
    .transform((raw, ctx) => {
      const cursor = decodeCursor(raw);

      if (cursor === null) {
        ctx.addIssue({
          code: "custom",
          message: "is not a cursor this endpoint issued",
        });
        return z.NEVER;
      }

      return cursor;
    })
    .optional(),
});

/**
 * A second alias for `profiles`, distinct from `sibling` below: `deckColumns` builds its own
 * correlated subqueries per nullable field, and those subqueries sit inside the same `dealable`
 * subquery `readDeckPage` builds from `undecidedBy`'s. Reusing `sibling` for both would have
 * the two collide; `filler` never appears outside this fill rule.
 */
const filler = alias(profiles, "filler");

/**
 * Which company a row belongs to: its `company_id`, which is what identity is since
 * docs/adr/0028 — a `name_key` both missed companies two Sources spelled differently and merged
 * namesakes that were never one company.
 *
 * A row with no `company_id` keys on its own id instead, so it is a company of one rather than a
 * Sibling of every other unassigned row. That case is what `assignCompanyIds` exists to prevent
 * and this expression exists to survive: `partition by company_id` would deal one card for every
 * row the assignment has not reached, and null `=` null is NULL, so such a row would not even
 * match its own swipe. The two halves are prefixed so that a `company_id` and an `id` can never
 * be read as the same key.
 */
const companyKeyOf = (table: { id: AnyPgColumn; companyId: AnyPgColumn }) =>
  sql<string>`coalesce('company:' || ${table.companyId}::text, 'profile:' || ${table.id}::text)`;

/** The current `profiles` row's company, as a value to partition, group or join on. */
export const companyPartition = companyKeyOf(profiles);

/**
 * Whether `other` is the current `profiles` row's company — a Sibling of it, or the row itself,
 * which every caller below either wants or excludes by id of its own.
 */
export const sameCompany = (other: {
  id: AnyPgColumn;
  companyId: AnyPgColumn;
}) => sql`${companyKeyOf(other)} = ${companyPartition}`;

/**
 * The newest Sibling by `created_at`, the higher `id` breaking a tie, whose own `fillerColumn`
 * states a value — read as `selected`, filtered and ordered on `fillerColumn` regardless, so a
 * value subquery and a provenance subquery for the same field always agree on which Sibling
 * won. One subquery per nullable field, so `website` may come from one Sibling and `founders`
 * from another.
 */
function newestSiblingStating<T>(
  db: Database,
  selected: SQL<T> | AnyPgColumn,
  fillerColumn: AnyPgColumn,
): SQL<T> {
  return sql<T>`(${db
    .select({ value: selected })
    .from(filler)
    .where(
      and(
        sameCompany(filler),
        ne(filler.id, profiles.id),
        isNotNull(fillerColumn),
      ),
    )
    .orderBy(desc(filler.createdAt), desc(filler.id))
    .limit(1)})`;
}

/**
 * `own` as dealt when the row states it, or the newest Sibling's value otherwise. A dealt row's
 * own non-null value is never replaced: `coalesce` evaluates the Sibling subquery only once
 * `own` is null. See docs/adr/0008 and docs/adr/0024 — this reads a Sibling's value and merges
 * nothing.
 */
function filled<T>(
  db: Database,
  own: AnyPgColumn,
  fillerColumn: AnyPgColumn,
): SQL<T> {
  return sql<T>`coalesce(${own}, ${newestSiblingStating<T>(db, fillerColumn, fillerColumn)})`;
}

/**
 * The provenance to deal alongside `filled`'s value for the same nullable `field`: this row's
 * own provenance where it states one, else whichever Sibling's value won — never null once a
 * Sibling fills the field, since the check constraint `profiles_provenance_covers_every_field`
 * guarantees a non-null field carries a non-null provenance for it.
 */
function filledProvenance(
  db: Database,
  field: NullableField,
  fillerColumn: AnyPgColumn,
): SQL<string | null> {
  const ownProvenance = sql<string | null>`${profiles.provenance} ->> ${field}`;
  const fillerProvenance = sql<string>`${filler.provenance} ->> ${field}`;

  return sql<
    string | null
  >`coalesce(${ownProvenance}, ${newestSiblingStating<string>(db, fillerProvenance, fillerColumn)})`;
}

/**
 * `website`, `founders`, `links` and `sources` as the Deck's card deals them: the row's own
 * value when it is non-null, otherwise the newest Sibling's (same `company_id`, a different
 * `id`, higher `id` breaking a tie) — decided per field, so `website` may come from one Sibling
 * while `founders` comes from another — and every Source that found the company, sorted. Split
 * out of `deckColumns` so `db/search.ts` can read the same fill rule for its own page's rows,
 * bounded the same way `deckColumns` already is: by the caller selecting it only for rows it has
 * already cut to a page. Does not include `location` or `provenance`, which stay `deckColumns`'
 * own — Search does not fill `location` (the Ticket's "Search fills nothing" for the row's own
 * fields) and does not send `provenance` at all.
 */
export const siblingFilledColumns = (db: Database) => ({
  website: filled<string | null>(db, profiles.website, filler.website).as(
    "website",
  ),
  founders: filled<Founder[] | null>(db, profiles.founders, filler.founders).as(
    "founders",
  ),
  links: filled<CompanyLinks | null>(db, profiles.links, filler.links).as(
    "links",
  ),
  sources: siblingSources(db).as("sources"),
});

/**
 * The Profile as the Deck deals it. `name_key` is left out because it is ingest's bookkeeping —
 * what the write key deduplicates on — and says nothing about the company on the card. `source`
 * is left out too, and answered instead by `sources` below: which one Source's row happened to
 * win the Deck's order is bookkeeping, while every Source that found the company is a fact about
 * it. See docs/adr/0028.
 *
 * `website`, `location`, `founders` and `links` are each dealt as the row's own value when it
 * is non-null, and otherwise as the value a Sibling (same `company_id`, a different `id`) states
 * for that field, the newest Sibling winning and the higher `id` breaking a tie. That fill is
 * decided per field, so `website` may come from one Sibling while `founders` comes from
 * another, and `provenance` is dealt to match — the provenance the filling Sibling records for
 * that field, never null once it is filled. A Sibling from a Retired Source fills in exactly the
 * same way, as one in an excluded Sector already does: the fill only ever fills a null, and a YC
 * company's Show HN row legitimately states the website its YC row leaves blank (docs/adr/0025).
 * A row's own non-null value is never replaced, so
 * two Sources that disagree are never reconciled; that stays deferred by docs/adr/0008 and
 * docs/adr/0024. `deckScore` below ranks on the row's own `sector` and `stage`, but on this same
 * filled `location` — `filledLocationCity` reads it the way this `location` column does — so a
 * card showing a filled location is ranked, and omitted by `dealableByArea`, by what it shows
 * rather than by a field the dealt row itself may leave null. See docs/adr/0034.
 */
const deckColumns = (db: Database) => ({
  id: profiles.id,
  name: profiles.name,
  description: profiles.description,
  sector: profiles.sector,
  stage: profiles.stage,
  location: filled<string | null>(db, profiles.location, filler.location).as(
    "location",
  ),
  ...siblingFilledColumns(db),
  provenance:
    sql<ProfileProvenance>`${profiles.provenance} || jsonb_build_object(
    'website', ${filledProvenance(db, "website", filler.website)},
    'location', ${filledProvenance(db, "location", filler.location)},
    'founders', ${filledProvenance(db, "founders", filler.founders)},
    'links', ${filledProvenance(db, "links", filler.links)}
  )`.as("provenance"),
  createdAt: profiles.createdAt,
});

// `foundersSoughtAt`, `foundersUnansweredRuns` and `boardSoughtAt` record what ingest did, not
// anything about the company, so the Deck neither reads nor shows any of them. See
// docs/adr/0016, Ticket #493 and docs/adr/0029.
export type DeckProfile = Omit<
  Profile,
  | "source"
  | "nameKey"
  | "websiteHost"
  | "companyId"
  | "foundersSoughtAt"
  | "foundersUnansweredRuns"
  | "boardSoughtAt"
  // A card never carries its archived marker, because a card is never an Archived row: every
  // read path that produces one applies `notArchived` first. There is nothing for the browser
  // to be told and nothing for it to decide. See docs/adr/0031.
  | "archivedAt"
  | "archivedReason"
> & {
  /** Every Source that found this company, sorted. See `siblingSources`. */
  readonly sources: string[];
  /** This company's open-role counts, read by `readHiringSummary` for the whole page in one
   * query. See docs/adr/0029. */
  readonly hiring: HiringSummary;
};

/** Every `profile`, each carrying its own entry of `hiring` — one query for the whole list,
 * never one per Profile, which is what keeps `readDeckPage` and `readKeptProfiles` free of an
 * N+1. */
async function withHiring<T extends { id: string }>(
  db: Database,
  rows: readonly T[],
): Promise<(T & { hiring: HiringSummary })[]> {
  const hiring = await readHiringSummary(
    db,
    rows.map((row) => row.id),
  );

  return rows.map((row) => ({
    ...row,
    hiring: hiring.get(row.id) ?? EMPTY_HIRING_SUMMARY,
  }));
}

export type DeckPage = {
  profiles: DeckProfile[];
  /** Null on the last page, which is how a caller knows the Deck is exhausted. */
  nextCursor: string | null;
};

/**
 * `location`'s city as `cityOf` reads it in `lib/location/bay-area.ts`: the text before the
 * first comma, trimmed and case-folded, or the whole trimmed, case-folded text when there is
 * no comma at all. `split_part` already returns the whole string when its delimiter is absent,
 * which is what lets this read the same as `cityOf` with no separate no-comma case. The ranking
 * tests hold this and `isBayArea` to the same answers.
 */
function cityOfSql(
  location: SQL<string | null> | AnyPgColumn,
): SQL<string | null> {
  return sql<
    string | null
  >`lower(regexp_replace(split_part(${location}, ',', 1), '^[[:space:]]+|[[:space:]]+$', '', 'g'))`;
}

/** The row's own `location`'s city. See `filledLocationCity` for the value the Deck ranks and
 * filters by, which is not this one. */
export const locationCity = cityOfSql(profiles.location);

/**
 * The city of the location a dealt card shows: `deckColumns`' `filled` location (the row's own,
 * else the newest Sibling's), read the same way `locationCity` reads the row's own. Both
 * `dealableByArea` and `deckScore`'s area term rank and omit on this rather than on
 * `locationCity`, so a card shown as Stockholm is never kept as unknown-location because the
 * winning row's own field happens to be null, and a card shown as San Francisco is never missed
 * as a match for the same reason. See docs/adr/0034.
 */
function filledLocationCity(db: Database): SQL<string | null> {
  return cityOfSql(
    filled<string | null>(db, profiles.location, filler.location),
  );
}

/**
 * Leaves a Company Profile out of what `dealable` answers with when the User Profile's stated
 * `area` rules it out: the filled location (see `filledLocationCity`) is known and not one of
 * the area's cities. A company whose filled location is null is never excluded by this — null is
 * not a claim that it is outside the area, per `isBayArea` in `lib/location/bay-area.ts` — and
 * stays, ranked after the area's own companies by `deckScore`'s area term.
 *
 * `area === null` adds no clause at all, rather than relying on `citiesInArea(null)`'s empty
 * list: testing "is the filled city in an empty list" would be true for no row, and `or`ed with
 * "is the filled city null" would exclude every company with a known location the moment no area
 * is stated, which is the opposite of docs/adr/0011's "stating nothing ranks nothing, and
 * removes nothing." See docs/adr/0034.
 */
export function dealableByArea(
  db: Database,
  userProfile: UserProfile,
): SQL | undefined {
  if (userProfile.area === null) {
    return undefined;
  }

  const city = filledLocationCity(db);

  return or(isNull(city), inArray(city, [...citiesInArea(userProfile.area)]));
}

const weighted = (matches: SQL, weight: number) =>
  sql`case when ${matches} then ${weight}::int else 0 end`;

/**
 * Whether `stages` is every value of `STATED_STAGE_VALUES` rather than a User's actual choice
 * among them. The first-run screen's checkboxes default to all checked (see
 * `app/onboarding/onboarding.tsx`), so a User who presses "Save" without touching anything
 * states this, not a preference for every Stage over `not-stated` — the same class of bug as
 * the `AREA` comment in that file describes for area: a screen's default read back as if a User
 * had chosen it. See docs/adr/0011: a preference reorders, and stating nothing reorders
 * nothing, and selecting everything is stating nothing with extra steps.
 *
 * Sectors get no equivalent check. Every Company Profile's `sector` is in `SECTOR_VALUES`,
 * `other` included, so a full Sector selection matches every row and adds the same sector
 * weight to all of them alike — it changes no order, so there is nothing here to guard
 * against. Stage is different only because `not-stated` is deliberately excluded from what a
 * User can select (docs/adr/0015), which is what leaves a `not-stated` Profile unmatched, and
 * last, when every selectable Stage is checked.
 */
function statesEveryStage(stages: UserProfile["stages"]): boolean {
  return STATED_STAGE_VALUES.every((stage) => stages.includes(stage));
}

/**
 * A Company Profile's score under `userProfile`, as SQL, so the Deck is ordered inside
 * Postgres rather than by fetching every row. Each unstated preference compiles to `false` and
 * adds nothing, which is how a User Profile that states nothing deals the Deck newest-first
 * without anyone checking for it: an empty array for the three list preferences, and a null
 * `area`, which `citiesInArea` answers with no cities. The Stage term compiles to the same
 * `false` when `userProfile.stages` states every Stage, for the reason `statesEveryStage`
 * explains.
 *
 * The area term ranks on `filledLocationCity`, the same location the dealt card shows, not on
 * the row's own `location` as the Sector and Stage terms do: see docs/adr/0034. `db` is needed
 * only for that one term's correlated Sibling subquery.
 */
export function deckScore(db: Database, userProfile: UserProfile): SQL<number> {
  return sql<number>`(${weighted(
    inArray(profiles.sector, userProfile.sectors),
    DECK_RANK_WEIGHTS.sector,
  )} + ${weighted(
    statesEveryStage(userProfile.stages)
      ? sql`false`
      : inArray(profiles.stage, userProfile.stages),
    DECK_RANK_WEIGHTS.stage,
  )} + ${weighted(
    inArray(filledLocationCity(db), [...citiesInArea(userProfile.area)]),
    DECK_RANK_WEIGHTS.area,
  )})`.mapWith(Number);
}

/**
 * A Company Profile's siblings: the rows sharing its `company_id`, which is one company found by
 * more than one Source. `(source, name_key)` is still the Catalogue's write key, so two Sources
 * that both found a company are two rows and stay two rows — docs/adr/0008 defers merging them,
 * docs/adr/0028 declined it again, and nothing here merges them. What the surfaces below do is
 * deal, Keep and group a company once, by reading its siblings as one. Aliases, because every
 * such clause is `profiles` joined to itself.
 */
const sibling = alias(profiles, "sibling");
const siblingSwipe = alias(swipes, "sibling_swipe");

/**
 * A third alias, for the Source attributions below, distinct from `sibling` and `filler` for the
 * reason `filler`'s comment gives: the subquery sits inside the same statement as both of them.
 */
const sourceSibling = alias(profiles, "source_sibling");

/**
 * Every Source that found the company on this card, sorted, as the Deck and the Watchlist deal
 * it. The row's own Source is in it because `sameCompany` counts the row itself, so a Company
 * Profile the assignment has not reached yet still names the Source that wrote it rather than
 * nothing at all.
 *
 * This is what the collapse was hiding: a company Pear, YC and Afore all list reads as better
 * founded than one a single list carries, and until docs/adr/0028 the dealt card said only which
 * row happened to win the Deck's order.
 */
function siblingSources(db: Database): SQL<string[]> {
  return sql<string[]>`array(${db
    .selectDistinct({ source: sourceSibling.source })
    .from(sourceSibling)
    .where(sameCompany(sourceSibling))
    .orderBy(asc(sourceSibling.source))})`;
}

/**
 * Has this reader decided nothing yet about the company on the current row, under any of its
 * Sources? A Keep or a Pass on one sibling speaks for every sibling, which is what keeps a
 * company a reader has already judged from coming back under its other Source's row.
 *
 * A Retired Source's sibling counts here, deliberately: a reader who Passed Sprocket when the
 * Deck still dealt it from Show HN has judged the company, and dealing it again under its YC row
 * would ask them twice — which is what docs/adr/0024 exists to prevent. See docs/adr/0025.
 *
 * `userId` is written into the subquery, as the single-row swipe clause it replaces wrote it:
 * per CLAUDE.md the RLS policies are a backstop and never the only control.
 */
const undecidedBy = (db: Database, userId: string) =>
  notExists(
    db
      .select({ decided: sql`1` })
      .from(siblingSwipe)
      .innerJoin(sibling, eq(sibling.id, siblingSwipe.profileId))
      .where(and(eq(siblingSwipe.userId, userId), sameCompany(sibling))),
  );

/**
 * One page of the Deck: the whole Catalogue of Company Profiles, minus the ones this reader has
 * already Kept or Passed, the ones in a Sector their User Profile excludes, the ones from a
 * Retired Source, and — once the User Profile states an area — the ones known to be outside it,
 * ranked by that User Profile and newest first within a rank. Ranked rather than filtered: a
 * Profile matching nothing the reader stated is still dealt, at the bottom, and an *unknown*
 * location is never treated as a known miss. The three exceptions are the Sector exclusion,
 * which is a preference (docs/adr/0011); the Retired Source, which is not a preference at all
 * (docs/adr/0025); and the area exclusion, which is a preference only once stated and only for a
 * known miss (docs/adr/0034).
 *
 * One card per company, not one per Source: of the siblings a Sector exclusion and a Retired
 * Source leave, the first by the Deck's own order is dealt and the rest are not, however the
 * pages are cut. The
 * ranking happens in the subquery because the window that picks the winner has to see the same
 * score the page is ordered by; the cursor then pages over the winners alone, and its
 * `(score, created_at, id)` is as unique among them as it was over the whole Catalogue.
 *
 * Every User deals from the same Catalogue, per docs/adr/0019. What makes one reader's Deck
 * differ from another's is their own swipes and their own User Profile, both of which are
 * written out in this query against `userId` rather than left to RLS: per CLAUDE.md the
 * policies are a backstop and never the only control, and neither the swipe exclusion nor the
 * ranking is something RLS could express in the first place.
 */
export async function readDeckPage(
  db: Database,
  {
    userId,
    limit,
    cursor,
  }: { userId: string; limit: number; cursor?: DeckCursor },
): Promise<DeckPage> {
  // `EMPTY_USER_PROFILE` is now safe to rank by, which it was not while its `area` was
  // "Bay Area": a User who has saved nothing and a User with no row at all state the same
  // nothing, and both deal the Deck newest-first. See docs/adr/0011.
  const userProfile =
    (await readSavedUserProfile(db, userId)) ?? EMPTY_USER_PROFILE;

  const dealt = dealtQuery(db, { userId, userProfile, limit, cursor }).as(
    "dealt",
  );

  // The page's own rows, joined back to `profiles` so `deckColumns` fills them and only them.
  // Ordered again, because a join does not keep the subquery's order.
  const rows = await db
    .select({ profile: deckColumns(db), score: dealt.score })
    .from(dealt)
    .innerJoin(profiles, eq(profiles.id, dealt.id))
    .orderBy(desc(dealt.score), desc(profiles.createdAt), desc(profiles.id));

  const page = rows.slice(0, limit);
  const last = page.at(-1);

  // One query for the whole page's `hiring`, after it is cut to `limit`: the extra row kept
  // only to answer "is there a next page?" never needs its own count.
  const withHiringCounts = await withHiring(
    db,
    page.map((row) => row.profile),
  );

  return {
    profiles: withHiringCounts,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeCursor({
            score: last.score,
            createdAt: last.profile.createdAt,
            id: last.profile.id,
          })
        : null,
  };
}

/**
 * The statement that decides which Company Profiles a page is cut from, and in what order:
 * `readDeckPage`'s own `dealable` window wrapped in the `limit + 1` the cursor pages over. The
 * `deckColumns` fill is deliberately not in it — that runs once the page is cut, for the page's
 * rows alone.
 *
 * Its own function, and exported, so `db/deck-scale.test.ts` can `EXPLAIN` the statement the
 * Deck actually runs rather than a hand-copied lookalike of it. This is where the cost of
 * dealing lives: every clause below runs over every undecided row in the Catalogue, so a
 * correlated subquery here that no index can serve is the difference between ~190ms and ~9s.
 * See #433.
 */
export function dealtQuery(
  db: Database,
  {
    userId,
    userProfile,
    limit,
    cursor,
  }: {
    userId: string;
    userProfile: UserProfile;
    limit: number;
    cursor?: DeckCursor;
  },
) {
  const score = deckScore(db, userProfile);

  /**
   * Every Company Profile this reader could still be dealt, each carrying its score and its
   * place among its siblings. `sibling_rank` is 1 for the one sibling that stands for the
   * company and counts up through the rest.
   *
   * The swipe clause sits here rather than outside because it answers for a whole company at
   * once — every sibling or none — so it cannot change which sibling wins, only whether the
   * company is dealt at all.
   */
  const dealable = db
    .select({
      // Only what ranking and paging need. The card itself, with its Sibling fill, is read by
      // `readDeckPage` for the page alone: `deckColumns` runs nine correlated subqueries a row,
      // and selected here they ran for every undecided Profile in the Catalogue before the page
      // was cut, so dealing grew with the square of the Catalogue. `company_id` is not selected
      // either: the window partitions by it directly, and no caller needs it.
      id: profiles.id,
      createdAt: profiles.createdAt,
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
        // Before the window above, not after it: a company a Retired Source and a live one both
        // found is dealt under the live Source's row rather than disappearing because the
        // retired row ranked first. The same rule docs/adr/0024 gives for a Sibling a Sector
        // exclusion removes. See docs/adr/0025.
        fromLiveSource,
        // Here for exactly that reason, and so in exactly that place: a company whose Archived
        // Sibling would have won the window is dealt under the Sibling that is not archived,
        // rather than vanishing with it. A company whose every Sibling is archived has no row
        // left here at all, which is what hiding it means. See docs/adr/0031.
        notArchived,
        // Same position, same reason: a Sibling known to be outside the stated area must not
        // hide a Sibling whose filled location is in it or unknown. See docs/adr/0034.
        dealableByArea(db, userProfile),
        undecidedBy(db, userId),
      ),
    )
    .as("dealable");

  // One more row than asked for: whether it comes back is the whole of the "is there a next
  // page?" question, and it costs one row rather than a second count query.
  return db
    .select({ id: dealable.id, score: dealable.score })
    .from(dealable)
    .where(
      and(
        sql`${dealable.siblingRank} = 1`,
        cursor === undefined
          ? undefined
          : sql`(${dealable.score}, ${dealable.createdAt}, ${dealable.id}) < (${cursor.score}::int, ${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`,
      ),
    )
    .orderBy(desc(dealable.score), desc(dealable.createdAt), desc(dealable.id))
    .limit(limit + 1);
}

/**
 * Is the swipe on the current row this reader's newest decision about the company — the one
 * that counts for all of its Sources' rows? For a query that has `profiles` joined to the
 * reader's `swipes`, which is how both the Watchlist and the News page read a Keep. Pair it
 * with `decision = 'keep'` and what survives is one row per company, or none where the reader's
 * newest word on it was a Pass.
 *
 * That is what makes a Pass cover a sibling Kept before this collapsing existed: the Pass is
 * newer, so the older Keep is not the decision that counts and the company leaves the Watchlist
 * and the News page together. Two Keeps can tie on `decided_at`, since a reader could have Kept
 * both siblings in one statement, which is why `(decided_at, id)` is compared as a pair: one of
 * them still has to win.
 *
 * `userId` is written into the subquery as it is into the join outside: per CLAUDE.md the RLS
 * policies are a backstop and never the only control.
 */
export const isNewestDecisionForCompany = (db: Database, userId: string) =>
  notExists(
    db
      .select({ newer: sql`1` })
      .from(siblingSwipe)
      .innerJoin(sibling, eq(sibling.id, siblingSwipe.profileId))
      .where(
        and(
          eq(siblingSwipe.userId, userId),
          sameCompany(sibling),
          sql`(${siblingSwipe.decidedAt}, ${sibling.id}) > (${swipes.decidedAt}, ${profiles.id})`,
        ),
      ),
  );

/**
 * Which Company Profile stands for a Kept company, among the Siblings that are not Archived:
 * the row the Keep was recorded against where that row is one of them, and otherwise the newest
 * Sibling that is, the higher `id` breaking a tie. 1 for the winner, counting up through the
 * rest, so a caller filters on `= 1` outside the window the way `readDeckPage` does.
 *
 * Shared by the Watchlist and the News page because it is the one rule that could go wrong in
 * two ways. It is the whole of how docs/adr/0031 keeps a reader's judgement: a Keep recorded
 * against a row that has since been Archived is not lost, it is shown under the live Sibling of
 * the same company — "the company keeps its record and loses only the retired attribution". A
 * company whose every Sibling is archived has no row to rank, so it leaves both pages, and the
 * swipe stays in the table against the row the reader actually swiped.
 *
 * Preferring the swiped row is what makes this change nothing for a company with no Archived
 * Sibling at all, which is almost all of them: that row always wins its own partition.
 */
export const keptSiblingRank = (keptProfileId: AnyPgColumn | SQL) =>
  sql<number>`row_number() over (partition by ${companyPartition} order by (${profiles.id} = ${keptProfileId}) desc, ${profiles.createdAt} desc, ${profiles.id} desc)`;

/**
 * Every company the reader currently Keeps, newest decision first, and one entry each however
 * many Sources found it. There is no Source clause here on purpose — a company Kept from a
 * Retired Source stays on the Watchlist, because retiring a Source takes it out of the Deck and
 * not out of the Catalogue (docs/adr/0025). Unlike
 * `readDeckPage` this is not paginated: the Watchlist is meant to show everything in one place,
 * and per the Ticket paging it is out of scope.
 *
 * What it shows is an Archived row's one difference from a Retired Source's: `keptSiblingRank`
 * above re-points the Keep at a Sibling that is not archived, so a Kept company that still has
 * a live Sibling stays on the Watchlist under that row, and a Kept lone Archived row leaves it.
 * Nothing is deleted either way. See docs/adr/0031, which amends docs/adr/0025 on this point.
 *
 * The Company Profiles are Catalogue and shared; the Keeps are not. So the reader is written
 * into the join on `swipes.user_id` and into the clause above, and nowhere else, which is the
 * whole of what makes this one User's Watchlist rather than everybody's. See docs/adr/0019.
 */
export async function readKeptProfiles(
  db: Database,
  userId: string,
): Promise<DeckProfile[]> {
  /** The Keep that counts for each company the reader Keeps, and the row it was recorded on. */
  const keep = db
    .select({
      profileId: swipes.profileId,
      decidedAt: swipes.decidedAt,
      companyKey: companyPartition.as("company_key"),
    })
    .from(profiles)
    .innerJoin(
      swipes,
      and(eq(swipes.profileId, profiles.id), eq(swipes.userId, userId)),
    )
    .where(
      and(eq(swipes.decision, "keep"), isNewestDecisionForCompany(db, userId)),
    )
    .as("current_keep");

  /** Which of that company's un-Archived Siblings the Watchlist shows it under. */
  const shown = db
    .select({
      id: profiles.id,
      decidedAt: keep.decidedAt,
      rank: keptSiblingRank(keep.profileId).as("shown_rank"),
    })
    .from(profiles)
    .innerJoin(keep, eq(keep.companyKey, companyPartition))
    .where(notArchived)
    .as("shown");

  const rows = await db
    .select(deckColumns(db))
    .from(shown)
    .innerJoin(profiles, eq(profiles.id, shown.id))
    .where(sql`${shown.rank} = 1`)
    .orderBy(desc(shown.decidedAt), desc(profiles.id));

  // One query for every Kept company's `hiring`, for the same reason `readDeckPage` takes it
  // after cutting to `limit`: the Watchlist is unpaged, so this is the whole list, once.
  return withHiring(db, rows);
}

export type SwipeRecord = {
  profileId: string;
  decision: SwipeDecision;
  decidedAt: Date;
};

/**
 * Records a Keep or a Pass, or returns null when there is no such Company Profile.
 *
 * Every Company Profile is visible to every signed-in User now that the Catalogue is shared
 * (docs/adr/0019), so this asks whether the row exists rather than who holds it. That is still
 * worth asking: without it a made-up id would come back as a foreign key violation — a 500 —
 * rather than as the 404 the route turns a null into. The insert policy in `db/schema.ts`
 * makes the same check underneath, in its `exists` clause.
 */
export async function recordSwipe(
  db: Database,
  {
    userId,
    profileId,
    decision,
  }: { userId: string; profileId: string; decision: SwipeDecision },
): Promise<SwipeRecord | null> {
  const [visible] = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(eq(profiles.id, profileId))
    .limit(1);

  if (visible === undefined) {
    return null;
  }

  // Swiping the same Profile again is a correction rather than a second decision, so the
  // primary key is the conflict target and the newer decision wins. One row, about the one
  // Company Profile swiped: the siblings it also speaks for are joined to it on `company_id` by
  // the reads above, so a decision covers a company it was never written against — including
  // one whose other Source's row was swiped before any of this existed.
  const [recorded] = await db
    .insert(swipes)
    .values({ userId, profileId, decision })
    .onConflictDoUpdate({
      target: [swipes.userId, swipes.profileId],
      set: { decision, decidedAt: sql`now()` },
    })
    .returning({
      profileId: swipes.profileId,
      decision: swipes.decision,
      decidedAt: swipes.decidedAt,
    });

  // The insert either returns its row or raises; a policy that refused it would have thrown.
  return recorded ?? null;
}

/**
 * Takes back this reader's decision about one Company Profile, and says whether there was one
 * to take back. The Deck's Undo, which is the whole of what this is for: the reader has just
 * Kept or Passed a card and meant not to.
 *
 * `recordSwipe` upserts on `(user_id, profile_id)`, so there is at most one row here and
 * deleting it leaves the reader with no decision about that Company Profile at all — the state
 * they were in before they swiped, not a third kind of decision.
 *
 * One row, about the one Company Profile swiped: its Siblings' swipes are left alone, as
 * `recordSwipe` leaves them alone. There is nothing to clear up, because `undecidedBy` is what
 * dealt the card in the first place — the Deck deals a company only while no Sibling of it has
 * a decision, so the swipe just made is that company's only one, and deleting it makes the
 * company dealable again. See docs/adr/0024.
 *
 * `userId` is written into the `where` rather than left to `swipes_delete_own`: per CLAUDE.md
 * the RLS policies are a backstop and never the only control. Without it this would be a
 * delete of whoever's row matched the id, and correct only for as long as the policy was.
 */
export async function undoSwipe(
  db: Database,
  { userId, profileId }: { userId: string; profileId: string },
): Promise<boolean> {
  const deleted = await db
    .delete(swipes)
    .where(and(eq(swipes.userId, userId), eq(swipes.profileId, profileId)))
    .returning({ profileId: swipes.profileId });

  return deleted.length > 0;
}
