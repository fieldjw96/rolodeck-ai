import { sql, type SQL } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgRole,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUid, authUsers, authenticatedRole } from "drizzle-orm/supabase";

import { AREA_VALUES, type Area } from "../lib/location/bay-area";
import { ARCHIVED_REASONS, type ArchivedReason } from "./archived-reasons";
import {
  EMPLOYMENT_TYPES,
  JOB_BOARD_PROVIDERS,
  JOB_BOARD_STATUSES,
  type EmploymentType,
  type JobBoardProvider,
  type LinkedBoardProvider,
  type JobBoardStatus,
} from "./opening-input";
import {
  SECTOR_VALUES,
  type CompanyLinks,
  type Founder,
  type Sector,
  type Stage,
} from "./profile-input";
import {
  NULLABLE_FIELDS,
  PROVENANCE_VALUES,
  PROVENANCED_FIELDS,
  type ProfileProvenance,
  type ProvenancedField,
} from "./provenance";

/**
 * A closed list of values as the SQL literals a `check` constraint compares against, so a
 * vocabulary is declared in TypeScript once and the constraint is built from it rather than
 * restated. Every `*_is_controlled` and `*_is_known` check below reads this.
 */
const literals = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(", ");

const provenanceLiterals = literals(PROVENANCE_VALUES);

const sectorLiterals = literals(SECTOR_VALUES);

const areaLiterals = literals(AREA_VALUES);

const archivedReasonLiterals = literals(ARCHIVED_REASONS);

/**
 * A company name reduced to what identity actually depends on: case-folded, with runs of
 * whitespace collapsed and the ends trimmed. See docs/adr/0008.
 *
 * One expression, used twice: as the definition of `profiles.name_key`, and by events ingest
 * to match an attendee a Source names against the Company Profiles already in the Deck. Kept
 * as the single source of that rule so there is never a second way of comparing names.
 */
export const nameKeyOf = (value: SQL): SQL =>
  // POSIX `[[:space:]]` rather than `\s`, which a TypeScript template literal would eat
  // before Postgres ever saw it. Every function here is IMMUTABLE, as a generated column
  // requires.
  sql`lower(btrim(regexp_replace(${value}, '[[:space:]]+', ' ', 'g')))`;

/**
 * A website reduced to the host that identifies a company: lower-cased, the scheme dropped,
 * everything from the first `/`, `?` or `#` dropped, and a leading `www.` stripped. Null in,
 * null out — not every Source states a website.
 *
 * One expression, used twice: as the definition of `profiles.website_host`, and by the coverage
 * report, which reads the column rather than reducing `website` a second way. It is the SQL twin
 * of `normaliseWebsiteHost` in `lib/ingest/luma-event-hosts.ts`, which decides the same thing
 * about text a human typed into a Luma profile box before any row exists to read. See
 * docs/adr/0028.
 */
export const websiteHostOf = (value: SQL): SQL =>
  // `split_part` returns the whole string when its delimiter is absent, so the three in a row
  // are "cut at the first of these, if there is one" three times over. Every function here is
  // IMMUTABLE, as a generated column requires.
  sql`nullif(regexp_replace(split_part(split_part(split_part(regexp_replace(lower(${value}), '^[a-z][a-z0-9+.-]*://', ''), '/', 1), '?', 1), '#', 1), '^www\\.', ''), '')`;

/**
 * The Postgres role every ingest path connects as. See docs/adr/0013.
 *
 * `.existing()` because Drizzle cannot say what matters about it — that it is not a superuser,
 * cannot create roles, is a member of nothing, and holds grants on four tables only — so
 * migrations `0008_ingest_role` and `0009_ingest_update_columns` create and grant it by hand, and
 * `db/testing/ingest-role-check.sql` fails the tests if the role is any broader. Declared here so
 * the policies below are part of the schema Drizzle diffs rather than SQL it has never heard of.
 */
export const ingestRole = pgRole("rolodeck_ingest").existing();

/**
 * Ingest writes Catalogue rows, which nobody owns and ingest does not sign in to read, so no
 * policy written for a signed-in User could match it; these admit it to one table outright
 * instead, and it bypasses RLS on those four. A policy is scoped to its table, so they
 * reach nothing else: `swipes`, `user_profiles` and `auth` carry no policy for this role and
 * no grant to it, and a missing grant fails before RLS is ever consulted. Not `for: "all"`,
 * which would read as a delete right on tables ingest has no business deleting from.
 */
const ingestPolicies = (table: string) => [
  pgPolicy(`${table}_ingest_select`, {
    for: "select",
    to: ingestRole,
    using: sql`true`,
  }),
  pgPolicy(`${table}_ingest_insert`, {
    for: "insert",
    to: ingestRole,
    withCheck: sql`true`,
  }),
  pgPolicy(`${table}_ingest_update`, {
    for: "update",
    to: ingestRole,
    using: sql`true`,
    withCheck: sql`true`,
  }),
];

const hasValidProvenance = (field: string) =>
  `provenance ->> '${field}' in (${provenanceLiterals})`;

const isNullable = (field: ProvenancedField): boolean =>
  (NULLABLE_FIELDS as readonly ProvenancedField[]).includes(field);

/**
 * The database's own half of the per-field provenance rule. Zod guards the boundary in
 * TypeScript; this guards it for anything that reaches Postgres another way, including the
 * ingest role, which bypasses RLS on this table but not a check constraint.
 */
const provenanceCoversEveryField = sql.raw(
  // A CHECK passes when it evaluates to NULL, and `null in (...)` is NULL, so a field with
  // no provenance key at all would slip through unwrapped. The coalesce is what turns a
  // missing field into a rejection rather than a silently unattributed value.
  `coalesce(\n  ${[
    ...PROVENANCED_FIELDS.filter((field) => !isNullable(field)).map(
      hasValidProvenance,
    ),
    // The nullable Profile fields each carry provenance exactly when they have a value to
    // attribute. See `NULLABLE_FIELDS` in `db/provenance.ts`.
    ...NULLABLE_FIELDS.flatMap((field) => [
      `(${field} is null) = (provenance ->> '${field}' is null)`,
      `(${field} is null or ${hasValidProvenance(field)})`,
    ]),
  ].join("\n  and ")}\n, false)`,
);

/**
 * One Company: the identity behind the Siblings, however many Sources found it. It holds no
 * fields of its own on purpose — a Company is the answer to "are these two rows the same
 * company?", not a better Company Profile — and nothing points at it but `profiles.company_id`.
 * Catalogue, so any signed-in User reads it and nobody owns it (docs/adr/0019).
 *
 * Ingest may select and insert, and may not update: a row with no fields has nothing to correct,
 * and a group whose membership changes gets a different `company_id` written onto its Profiles
 * rather than a rewritten `companies` row. See docs/adr/0028 and docs/adr/0013.
 */
export const companies = pgTable(
  "companies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy("companies_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    pgPolicy("companies_ingest_select", {
      for: "select",
      to: ingestRole,
      using: sql`true`,
    }),
    pgPolicy("companies_ingest_insert", {
      for: "insert",
      to: ingestRole,
      withCheck: sql`true`,
    }),
  ],
);

export type Company = typeof companies.$inferSelect;

export const profiles = pgTable(
  "profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * Which ingest path wrote this row: `yc`, `sec-form-d`, and so on. Not a Profile field and
     * so not provenanced — `provenance` says what kind of value each field is, per CONTEXT.md,
     * while this says which pipeline produced the record. It is half the natural key below.
     */
    source: text("source").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    sector: text("sector").notNull(),
    stage: text("stage").notNull(),
    website: text("website"),
    /**
     * A human-readable place, such as "San Francisco, CA" — nullable because not every
     * Source states one. See CLAUDE.md: the product's central "Bay Area" claim is otherwise
     * unenforceable and unverifiable.
     */
    location: text("location"),
    /**
     * The people a Source states are behind the company, as that Source stated them. One
     * jsonb value rather than a child table because it arrives from one Source as a whole and
     * is replaced as a whole on re-ingest, the same shape `provenance` has. Null when the
     * Source stated nobody, never an empty list: see `founderListSchema`.
     */
    founders: jsonb("founders").$type<Founder[]>(),
    /** The company's own links beyond `website`. Null when the Source stated none. */
    links: jsonb("links").$type<CompanyLinks>(),
    /**
     * When the team-page enrichment last read this company's own site looking for founders, or
     * null if it never has. Not a Profile field and so not provenanced, like `created_at`: it
     * says what ingest did, not what the company is. It is what tells "never looked" apart from
     * "looked, and the page named nobody", which `founders` being null cannot say on its own
     * because null there already means the Source stated none. See docs/adr/0016.
     */
    foundersSoughtAt: timestamp("founders_sought_at", { withTimezone: true }),
    /**
     * Consecutive team-page runs that read this company's site and got no answer from the
     * model at all — not "the page named nobody", which is `founders_sought_at` with `founders`
     * still null, but the model writing nothing for this company's file. Reset to 0 the moment
     * a run gets any answer, however read, or otherwise records this Profile as attempted.
     * Reaching `TEAM_PAGE_UNANSWERED_RUN_LIMIT` (`db/team-pages.ts`) is itself recorded as an
     * attempt, which sets `founders_sought_at` and so starts the usual
     * `TEAM_PAGE_RETRY_AFTER_DAYS` backoff — otherwise a company whose site keeps costing the
     * model's run its turns before it can write would be re-read and resent to the model every
     * day for nothing. See Ticket #493.
     */
    foundersUnansweredRuns: integer("founders_unanswered_runs")
      .notNull()
      .default(0),
    /**
     * When the Open roles run last read this company's own site looking for a link to its job
     * board, or null if it never has. Not a Profile field and so not provenanced, exactly like
     * `founders_sought_at` above, and there for the same reason: a company whose site links no
     * board writes no `job_boards` row, so without this there would be nothing to tell "never
     * looked" from "looked, and the site linked no board", and the never-checked-first queue in
     * `selectOpeningsCandidates` would hand every run the same companies forever.
     *
     * Only ever written when the site was read. A Profile whose board is already known is
     * checked through the board's own API and its site is not read again, which is why ordering
     * the queue coalesces this with `job_boards.checked_at` rather than reading either alone.
     * See docs/adr/0029.
     */
    boardSoughtAt: timestamp("board_sought_at", { withTimezone: true }),
    provenance: jsonb("provenance").$type<ProfileProvenance>().notNull(),
    /**
     * The name reduced to what identity actually depends on: case-folded, with runs of
     * whitespace collapsed and the ends trimmed. Generated by Postgres rather than computed in
     * TypeScript so that the key a row is deduplicated on cannot disagree with the name it
     * carries, whichever path wrote it. See docs/adr/0008.
     */
    nameKey: text("name_key").generatedAlwaysAs(nameKeyOf(sql.raw("name"))),
    /**
     * The host of `website`, reduced by `websiteHostOf` above: the part of a website that says
     * which company this is. Generated by Postgres for the same reason `name_key` is — the value
     * the identity rules compare cannot disagree with the website the row carries — and null
     * exactly when `website` is. See docs/adr/0028.
     */
    websiteHost: text("website_host").generatedAlwaysAs(
      websiteHostOf(sql.raw("website")),
    ),
    /**
     * The Company this row is one Source's account of, or null for a row written before
     * `assignCompanyIds` last ran. Nullable because the assignment happens after the write and
     * not inside it: `(source, name_key)` is still the write key (docs/adr/0008), so a Source's
     * upsert never depends on the identity rules having been right. Every reader that collapses
     * Siblings reads this column; see docs/adr/0028.
     */
    companyId: uuid("company_id").references(() => companies.id),
    /**
     * When this Company Profile was Archived, or null — the common case — for one the app still
     * shows. Not a Profile field and so not provenanced, like `created_at`: it says what the
     * product does with the record, not what the company is.
     *
     * Archived means hidden from every signed-in read and not deleted: the row stays, and so do
     * the Keeps, Passes, News Attributions and Attendances pointing at it. See docs/adr/0031,
     * `notArchived` in `db/archived.ts` — the one predicate every read path uses — and
     * CONTEXT.md for the term.
     */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /**
     * Why, from the closed list in `ARCHIVED_REASONS`, and null exactly when `archived_at` is.
     * Held to both by `profiles_archived_reason_matches_archived_at` below, so neither "archived
     * for no stated reason" nor "a reason for a row that is not archived" is representable.
     */
    archivedReason: text("archived_reason").$type<ArchivedReason>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check("profiles_provenance_covers_every_field", provenanceCoversEveryField),
    /**
     * An Archived Company Profile states why it is archived, and one that is not states
     * nothing. The database's own half of `ARCHIVED_REASONS` being closed, matching
     * `profiles_sector_is_controlled`: the ingest role may set these two columns and bypasses
     * RLS on this table, so this is what stops `archived_reason` drifting into free text or a
     * row being hidden with no decision recorded against it. See docs/adr/0031.
     */
    check(
      "profiles_archived_reason_matches_archived_at",
      sql.raw(
        `(archived_at is null) = (archived_reason is null)\n  and (archived_reason is null or archived_reason in (${archivedReasonLiterals}))`,
      ),
    ),
    /**
     * The database's own half of the Sector vocabulary being closed. Zod guards the boundary
     * in TypeScript; this guards it for the ingest role, which bypasses RLS on this table but
     * not a check constraint, so `sector` cannot drift back to free text through it.
     */
    check(
      "profiles_sector_is_controlled",
      sql.raw(`sector in (${sectorLiterals})`),
    ),
    /**
     * The natural key ingest is idempotent on: one Company Profile per company name, per
     * Source, globally. It is a constraint rather than a convention because the write path
     * runs as the ingest role, which bypasses RLS on this table, and a duplicate it created
     * would be a second card for the same company in the Deck, not an error anything would
     * raise. Formerly `(owner_id, source, name_key)`; see docs/adr/0008 and docs/adr/0019.
     */
    uniqueIndex("profiles_source_name_key_idx").on(table.source, table.nameKey),
    /**
     * Orders `readDeckPage`'s rows newest first. It no longer carries the whole `order by`:
     * the Deck ranks by a score computed from the User Profile, which no index can hold, and
     * sorting the Catalogue is cheap at this volume. See docs/adr/0011.
     */
    index("profiles_created_at_id_idx").on(
      table.createdAt.desc(),
      table.id.desc(),
    ),
    /**
     * Every collapse of Siblings is a partition or a join on this column, so it is indexed: the
     * Deck's window, the News page's group, the Diary's attendees and the coverage report all
     * read it over the whole Catalogue. See docs/adr/0028.
     */
    index("profiles_company_id_idx").on(table.companyId),
    /**
     * The same collapse, keyed the way the Deck's own correlated subqueries key it. The
     * expression here **must stay identical to `companyKeyOf` in `db/deck.ts`**; a drift leaves
     * Postgres unable to match the index to the query and the seq scans come straight back.
     *
     * `profiles_company_id_idx` above indexes `company_id` alone, which serves a plain join or
     * group but not this: `sameCompany` compares
     * `coalesce('company:' || company_id::text, 'profile:' || id::text)`, and an index on the
     * bare column cannot answer an expression. Since docs/adr/0034 that expression sits inside
     * `dealableByArea` and `deckScore`'s area term, both of which run per undecided row, so
     * without this index each one seq-scanned the whole Catalogue: a 7,300-row Catalogue took
     * ~9.4s to deal its first Bay Area page where ~190ms was the cost before. See #433 and
     * `db/deck-scale.test.ts`, which holds both the time and the plan shape.
     *
     * The trailing `(created_at desc, id desc)` is `newestSiblingStating`'s own `order by`, so
     * the Sibling subqueries read the winning row straight off the index rather than sorting
     * each company's rows to find it.
     */
    index("profiles_company_key_idx").on(
      sql`(coalesce('company:' || company_id::text, 'profile:' || id::text))`,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    /**
     * Every read path in the app now carries `notArchived`, which is `archived_at is null`, so
     * the column is indexed: the Deck, the Watchlist, News, the Diary and the coverage report
     * each apply it over the whole Catalogue. A plain btree rather than a partial index on
     * `archived_at is null` deliberately — the coverage report counts the Archived rows too, and
     * one index answers both questions. See docs/adr/0031.
     */
    index("profiles_archived_at_idx").on(table.archivedAt),
    /**
     * A Company Profile is Catalogue, so any signed-in User reads it and nobody owns it — see
     * docs/adr/0019. Defining any policy makes Drizzle enable RLS on the table, so the
     * anonymous role — which Supabase grants table privileges to by default — matches no
     * policy and still sees no rows. `authenticated`, never `anon`.
     */
    pgPolicy("profiles_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    ...ingestPolicies("profiles"),
  ],
);

export type Profile = typeof profiles.$inferSelect;
export type NewProfile = typeof profiles.$inferInsert;

/**
 * The two swipe actions, spelled as CONTEXT.md spells them. Keep marks a Profile worth a
 * conversation; Pass dismisses it from the current Deck without deleting the Profile, which
 * is why a decision is a row of its own rather than a column on `profiles`.
 */
export const SWIPE_DECISIONS = ["keep", "pass"] as const;

export type SwipeDecision = (typeof SWIPE_DECISIONS)[number];

const decisionLiterals = SWIPE_DECISIONS.map((value) => `'${value}'`).join(
  ", ",
);

export const swipes = pgTable(
  "swipes",
  {
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    decision: text("decision").$type<SwipeDecision>().notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    /**
     * One decision per user per Profile: swiping again is a correction, not a second row, so
     * the Deck cannot end up excluding a Profile for two contradictory reasons.
     */
    primaryKey({ columns: [table.userId, table.profileId] }),
    // Text plus a check rather than an enum, matching how `provenance` is constrained: the
    // set is closed in Postgres as well as in TypeScript, including for the ingest path.
    check(
      "swipes_decision_is_a_swipe",
      sql.raw(`decision in (${decisionLiterals})`),
    ),
    pgPolicy("swipes_select_own", {
      for: "select",
      to: authenticatedRole,
      using: sql`${authUid} = ${table.userId}`,
    }),
    /**
     * A decision can only ever be recorded, or corrected, against the signed-in user, and
     * only about a Profile that user can see. A foreign key does not consult RLS, so without
     * the `exists` — which reads `profiles` through its own policy — an id belonging to
     * somebody else would be accepted here.
     */
    pgPolicy("swipes_insert_own", {
      for: "insert",
      to: authenticatedRole,
      withCheck: sql`${authUid} = ${table.userId} and exists (select 1 from ${profiles} where ${profiles.id} = ${table.profileId})`,
    }),
    pgPolicy("swipes_update_own", {
      for: "update",
      to: authenticatedRole,
      using: sql`${authUid} = ${table.userId}`,
      withCheck: sql`${authUid} = ${table.userId} and exists (select 1 from ${profiles} where ${profiles.id} = ${table.profileId})`,
    }),
    /**
     * There is a delete policy now, which there deliberately was not while nothing in the app
     * un-swiped a Profile: the Deck's Undo takes back the decision the reader just made, and
     * taking one back is deleting the row rather than recording a third kind of decision —
     * one row per reader per Profile is what the primary key above is for, and a Profile with
     * no row is exactly a Profile with no decision, which is the state Undo restores.
     *
     * `using` alone, with no `with check`: a delete has no new row to check, and a reader may
     * only ever reach their own swipes. Another User's row is invisible to it rather than
     * refused, so an undo aimed at somebody else's decision deletes nothing. See
     * `undoSwipe` in `db/deck.ts`, which writes the same clause into its own `where` because
     * per CLAUDE.md this policy is a backstop and never the only control.
     */
    pgPolicy("swipes_delete_own", {
      for: "delete",
      to: authenticatedRole,
      using: sql`${authUid} = ${table.userId}`,
    }),
  ],
);

export type Swipe = typeof swipes.$inferSelect;
export type NewSwipe = typeof swipes.$inferInsert;

/**
 * The owner's stated preferences, which the ranking Ticket reads. See CONTEXT.md: a User
 * Profile is distinct from a Company Profile, and this table is keyed by user id rather than
 * having an id of its own because the owner has exactly one row — see `readUserProfile` in
 * `db/user-profile.ts` for what a never-saved owner reads instead of a missing row.
 */
export const userProfiles = pgTable(
  "user_profiles",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    sectors: text("sectors").array().$type<Sector[]>().notNull().default([]),
    stages: text("stages").array().$type<Stage[]>().notNull().default([]),
    // One of `AREA_VALUES` or null — a choice, not free text, held to that by
    // `user_profiles_area_is_controlled` below. Still `text` rather than a Postgres enum: a
    // second area later should be one more literal in `AREA_VALUES`, not a type change and a
    // migration that rewrites a type. See Ticket #375.
    //
    // Nullable, and with no default, because "not stated" has to be representable in a saved
    // row. `sectors`, `stages` and `excluded_sectors` each say that with an empty array, and
    // `area` had no way to say it at all: `NOT NULL DEFAULT 'Bay Area'` meant every row that
    // existed stated an area whether its User had chosen one or not, so saving any preference
    // switched on area ranking at weight 1 and quietly reordered the Deck. `db/deck.ts` worked
    // around it by treating a *missing row* as `area: ""`, which left a saved row with nothing
    // stated impossible to express. Null is that state. See docs/adr/0011 and Ticket #191.
    area: text("area").$type<Area>(),
    excludedSectors: text("excluded_sectors")
      .array()
      .$type<Sector[]>()
      .notNull()
      .default([]),
  },
  (table) => [
    /**
     * The database's own half of the Sector vocabulary being closed, matching
     * `profiles_sector_is_controlled`: `sectors` and `excluded_sectors` can only ever hold
     * values from the closed list, even for a write that reaches Postgres some way other than
     * this app's own Zod boundary. `<@` is "is contained by".
     */
    check(
      "user_profiles_sectors_are_controlled",
      sql.raw(`sectors <@ array[${sectorLiterals}]::text[]`),
    ),
    check(
      "user_profiles_excluded_sectors_are_controlled",
      sql.raw(`excluded_sectors <@ array[${sectorLiterals}]::text[]`),
    ),
    /**
     * The same for `area`, built from `AREA_VALUES` the way the two above are built from
     * `SECTOR_VALUES`: a stated area is one this app can honour, or it is not stored at all.
     * Null passes — "stated no area" is a real answer, and the one most rows hold.
     *
     * This is what makes stating an area safe. While the column was free text, "San Francisco"
     * was accepted, matched no Bay Area city list, and so widened that User's Diary to every
     * startup event on earth. See Ticket #375 and migration `0019_area_is_a_choice`.
     */
    check(
      "user_profiles_area_is_controlled",
      sql.raw(`area is null or area in (${areaLiterals})`),
    ),
    /**
     * A Sector cannot be both stated and excluded at once — the rule the Ticket asks be
     * enforced rather than documented. `&&` is array overlap: true when the two sets share at
     * least one element.
     */
    check(
      "user_profiles_sectors_excluded_disjoint",
      sql`not (${table.sectors} && ${table.excludedSectors})`,
    ),
    /**
     * The only way to read or write a User Profile is to be signed in as its owner, matching
     * the pattern `profiles` and `swipes` already use.
     */
    pgPolicy("user_profiles_select_own", {
      for: "select",
      to: authenticatedRole,
      using: sql`${authUid} = ${table.userId}`,
    }),
    pgPolicy("user_profiles_insert_own", {
      for: "insert",
      to: authenticatedRole,
      withCheck: sql`${authUid} = ${table.userId}`,
    }),
    pgPolicy("user_profiles_update_own", {
      for: "update",
      to: authenticatedRole,
      using: sql`${authUid} = ${table.userId}`,
      withCheck: sql`${authUid} = ${table.userId}`,
    }),
  ],
);

export type UserProfileRow = typeof userProfiles.$inferSelect;
export type NewUserProfileRow = typeof userProfiles.$inferInsert;

/**
 * Every article News has read, stored once whoever it turns out to be about.
 *
 * The articles and the attributions are apart, per docs/adr/0022. This table is the article: one
 * row per `url`, written whether or not it matches a single Company Profile. `news_items` below
 * is the attribution, written only for a pair the matcher scored above zero.
 *
 * Keeping the ones that match nothing is what lets a Company Profile entering the Catalogue next
 * month be scored, on its first run, against everything already read — so it arrives with its
 * News instead of waiting for the next thing published about it. It is also the half of
 * docs/adr/0010's reasoning that survives: the articles are all still here for a retuned rule to
 * re-score, without fetching anything again.
 *
 * History search results are here too, since docs/adr/0024, and they carry
 * `searched_for_profile_id` so that docs/adr/0018's rule survives the move: a search result is
 * scored against the Company Profile it was searched for and no other, on this run and on every
 * later one. A feed or Launch HN article leaves the column null, which means the opposite — this
 * article belongs to the whole Catalogue and is scored against every Profile.
 */
export const newsArticles = pgTable(
  "news_articles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    /** Half of what the matcher reads, as on `news_items`. */
    description: text("description"),
    url: text("url").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    /** The publication, as the feed it came from names it: "Techmeme", not a hostname. */
    sourceName: text("source_name").notNull(),
    /**
     * The Company Profile a history search found this article for, or null when a feed or Launch
     * HN read it. Written once, when the row is first stored, and never updated: an article a
     * feed carried first is Catalogue, and a search finding the same url later does not narrow
     * it. See docs/adr/0024.
     */
    searchedForProfileId: uuid("searched_for_profile_id").references(
      () => profiles.id,
      { onDelete: "cascade" },
    ),
    /** When this article was first read. Not touched when a later run reads it again. */
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    /** As on `news_items`: the ingest role bypasses RLS here but not a check constraint. */
    check("news_articles_url_is_http", sql.raw("url ~ '^https?://'")),
    /**
     * The natural key: one row per article, however many runs or feeds carry it. Globally and
     * not per Company Profile, which is the whole point of the table.
     */
    uniqueIndex("news_articles_url_idx").on(table.url),
    /** Scoring a new Company Profile against the stored articles reads them newest first. */
    index("news_articles_published_at_idx").on(table.publishedAt.desc()),
    /**
     * Catalogue, readable by any signed-in User, as `news_items` is — although nothing in the
     * app reads this table yet: the page reads attributions. There is no insert or update
     * policy for `authenticated`; ingest is the only writer, per docs/adr/0013.
     */
    pgPolicy("news_articles_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    ...ingestPolicies("news_articles"),
  ],
);

export type NewsArticleRow = typeof newsArticles.$inferSelect;
export type NewNewsArticleRow = typeof newsArticles.$inferInsert;

/**
 * Which Company Profiles a News run has already taken care of: scored against every stored
 * `news_articles` row, and searched for over `HISTORY_WINDOW_DAYS` of Hacker News.
 *
 * Recorded rather than inferred from whether the Profile has `news_items` rows, because finding
 * nothing is the ordinary outcome for a two-person company, and inferring it would mean
 * searching for that company again every day forever. A row means both halves happened and the
 * write that followed them succeeded; a search that failed, or a Profile the run's cap never
 * reached, leaves no row and is tried again. See docs/adr/0022.
 */
export const newsProfileCoverage = pgTable(
  "news_profile_coverage",
  {
    profileId: uuid("profile_id")
      .primaryKey()
      .references(() => profiles.id, { onDelete: "cascade" }),
    coveredAt: timestamp("covered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    /** Catalogue: a statement about a Company Profile, which is Catalogue. See docs/adr/0019. */
    pgPolicy("news_profile_coverage_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    /**
     * Select and insert only, and no update policy or grant: a Profile is covered once and the
     * row never changes. `ingestPolicies` is not used here for that reason — an update right
     * nothing exercises is one nobody would notice being exercised.
     */
    pgPolicy("news_profile_coverage_ingest_select", {
      for: "select",
      to: ingestRole,
      using: sql`true`,
    }),
    pgPolicy("news_profile_coverage_ingest_insert", {
      for: "insert",
      to: ingestRole,
      withCheck: sql`true`,
    }),
  ],
);

export type NewsProfileCoverageRow = typeof newsProfileCoverage.$inferSelect;

/**
 * Which Company Profiles have had their own-site search run again under the news-only rule.
 *
 * `news_profile_coverage` above says a Profile's first run happened, and under docs/adr/0022
 * that was for good: searched for once ever. Everything the `site` query found before
 * docs/adr/0024 was scored by `scoreNewsMatch` alone, which scores a company's own post 0, and a
 * 0 was stored nowhere — so those articles were dropped and the Profile was never searched
 * again. This table is how they are recovered: one more `site` query per already-covered
 * Profile, once, with the result kept this time.
 *
 * A second table rather than a column on `news_profile_coverage`, because that table is
 * insert-only by grant and by design — ingest may not update it at all — and because the two
 * facts are different: one says a Profile has been covered, the other says a past coverage has
 * been repaired. A row here is written only when the re-search succeeded and the write that
 * followed it did; a failed re-search leaves none and is retried on a later run.
 */
export const newsProfileSiteRecovery = pgTable(
  "news_profile_site_recovery",
  {
    profileId: uuid("profile_id")
      .primaryKey()
      .references(() => profiles.id, { onDelete: "cascade" }),
    recoveredAt: timestamp("recovered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    /** Catalogue, and on exactly `news_profile_coverage`'s terms: see its policies above. */
    pgPolicy("news_profile_site_recovery_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    pgPolicy("news_profile_site_recovery_ingest_select", {
      for: "select",
      to: ingestRole,
      using: sql`true`,
    }),
    pgPolicy("news_profile_site_recovery_ingest_insert", {
      for: "insert",
      to: ingestRole,
      withCheck: sql`true`,
    }),
  ],
);

export type NewsProfileSiteRecoveryRow =
  typeof newsProfileSiteRecovery.$inferSelect;

/**
 * News: an article attributed to a Company Profile, one row per pair.
 *
 * A pair the matcher scored above zero, with that `confidence` beside it. Which of them a User
 * sees is decided when reading, against `NEWS_DISPLAY_THRESHOLD`, never when writing: the first
 * threshold will be wrong, and an article dropped at fetch time is one that retuning cannot
 * bring back without fetching it again. See docs/adr/0010, and docs/adr/0022 for why the pairs
 * scoring exactly zero stopped being rows while the articles themselves are all kept, in
 * `news_articles` above.
 */
export const newsItems = pgTable(
  "news_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The Company Profile the matcher attributed this article to. */
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    /** Stored although nothing displays it yet: it is half of what the matcher read, so a
     * retuned rule can re-score what is already here. */
    description: text("description"),
    url: text("url").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    /** The publication, as the feed it came from names it: "Techmeme", not a hostname. */
    sourceName: text("source_name").notNull(),
    /** From `scoreNewsMatch` in `lib/news/match.ts`. Double precision rather than `real`, so
     * a score of exactly 0.6 compares equal to a threshold of 0.6. */
    confidence: doublePrecision("confidence").notNull(),
    /** When this article was first stored. Not touched when a later run updates the row. */
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "news_items_confidence_is_a_proportion",
      sql.raw("confidence >= 0 and confidence <= 1"),
    ),
    /**
     * The page renders `url` as a link, and the ingest role bypasses RLS on this table but not a
     * check constraint, so a `javascript:` URL cannot reach an `href` through it.
     */
    check("news_items_url_is_http", sql.raw("url ~ '^https?://'")),
    /**
     * The natural key News ingest is idempotent on: an attribution is stored once per Company
     * Profile, however many runs return it. Per Company Profile rather than globally, because
     * one article about two companies is news about each. See docs/adr/0010.
     */
    uniqueIndex("news_items_profile_id_url_idx").on(table.profileId, table.url),
    /** The News page reads items newest first. */
    index("news_items_published_at_idx").on(table.publishedAt.desc()),
    /**
     * Read-only to the app, and readable by any signed-in User: an attribution is Catalogue,
     * like the article it is about — docs/adr/0019. There is no insert or update policy for
     * `authenticated`: nothing in the app writes News, only the ingest script, as the ingest
     * role — docs/adr/0013.
     */
    pgPolicy("news_items_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    ...ingestPolicies("news_items"),
  ],
);

export type NewsItem = typeof newsItems.$inferSelect;
export type NewNewsItem = typeof newsItems.$inferInsert;

/**
 * The Diary's Events. An Event exists in its own right, per CONTEXT.md: `YC Demo Day` is one
 * row that many companies attend, not one row per attending company, which is why attendance
 * is a join table below rather than a column here.
 */
export const events = pgTable(
  "events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Which ingest path wrote this row, as on `profiles`: `techmeme-events`, and so on. */
    source: text("source").notNull(),
    /**
     * The Source's own identifier for the Event: an iCalendar `UID`, a JSON-LD `@id`. Both
     * events Sources publish one, which is what ADR 0008 found `profiles` had no field for;
     * here it exists, and it survives a Source correcting an Event's name or moving its date,
     * which a key on the name would not. Half the natural key below.
     */
    externalId: text("external_id").notNull(),
    name: text("name").notNull(),
    /** Calendar dates in the Event's own local time, not instants: a Diary is read by day. */
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }),
    /**
     * The clock time the Source stated the Event starts at, in the Event's own local time —
     * `17:00` for a 5pm San Francisco mixer and for a 5pm Austin one alike, with no conversion
     * either way. Null where the Source states only a date, as Techmeme's all-day feed does.
     *
     * Beside `startDate` rather than replacing it: `startDate` stays the day a person in the
     * room would call it, and the Diary is still read, filtered and ordered by day. This is
     * only what is shown next to that day. Storing the offset as well is a later Ticket's
     * question, if a non-Pacific Event ever matters.
     */
    startTime: time("start_time"),
    location: text("location"),
    url: text("url").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check(
      "events_end_date_not_before_start_date",
      sql`${table.endDate} is null or ${table.endDate} >= ${table.startDate}`,
    ),
    /**
     * The natural key events ingest is idempotent on, and a constraint rather than a
     * convention for the reason `profiles` gives: the write path bypasses RLS.
     */
    uniqueIndex("events_source_external_id_idx").on(
      table.source,
      table.externalId,
    ),
    /** The Diary reads in date order. */
    index("events_start_date_idx").on(table.startDate),
    /** An Event is Catalogue: the same row for every User. See docs/adr/0019. */
    pgPolicy("events_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    ...ingestPolicies("events"),
  ],
);

/**
 * A Company Profile a Source states takes part in an Event. Many-to-many: one Event has many
 * companies and one company many Events. Only ever what a Source states, never inferred — see
 * `eventInputSchema.attendees`.
 */
export const eventAttendances = pgTable(
  "event_attendances",
  {
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.eventId, table.profileId] }),
    /** The other direction: every Event one Company Profile attends. */
    index("event_attendances_profile_id_idx").on(table.profileId),
    /**
     * Visible exactly when both ends are, which is now always: an Attendance is a statement
     * about an Event and a Company Profile, both Catalogue, so it is Catalogue too — see
     * docs/adr/0019. Written as `true` rather than as the two `exists` clauses it replaces,
     * because those read `events` and `profiles` through policies that now say `true`
     * themselves, and a check that cannot fail reads as one that can. There is no write
     * policy for `authenticated`: ingest is the only writer.
     */
    pgPolicy("event_attendances_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    ...ingestPolicies("event_attendances"),
    /**
     * The one delete ingest may make anywhere. `persistEvents` replaces an Event's Attendance
     * wholesale on every run, so a company a Source stops naming stops being linked.
     */
    pgPolicy("event_attendances_ingest_delete", {
      for: "delete",
      to: ingestRole,
      using: sql`true`,
    }),
  ],
);

/**
 * The job board one company's own site links to: which provider, which board on it, and what
 * the last check of it found.
 *
 * One row per Company Profile, keyed by it, because a company has one careers page and the
 * board it links from it. A row exists only once a board has been found: a site that links
 * none leaves no row at all, and `profiles.board_sought_at` is what records that it was read.
 *
 * Catalogue, per docs/adr/0019: no `owner_id`, the same row for every User. See docs/adr/0029.
 */
export const jobBoards = pgTable(
  "job_boards",
  {
    profileId: uuid("profile_id")
      .primaryKey()
      .references(() => profiles.id, { onDelete: "cascade" }),
    provider: text("provider").$type<LinkedBoardProvider>().notNull(),
    /** The board's own name on that provider — the `<board>` in `jobs.lever.co/<board>`. */
    board: text("board").notNull(),
    /** The link as the company's own page stated it, so a stored board can be traced back. */
    boardUrl: text("board_url").notNull(),
    /** When this board was last asked for its postings, whatever the answer was. */
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
    status: text("status").$type<JobBoardStatus>().notNull(),
  },
  () => [
    /**
     * Text plus a check rather than an enum, the way `sector` and `decision` are constrained:
     * the set is closed in Postgres as well as in TypeScript, including for the ingest role,
     * which bypasses RLS on this table but not a check constraint. A fourth ATS is one more
     * literal in `JOB_BOARD_PROVIDERS` and a migration, not a type change.
     */
    check(
      "job_boards_provider_is_known",
      sql.raw(`provider in (${literals(JOB_BOARD_PROVIDERS)})`),
    ),
    check(
      "job_boards_status_is_known",
      sql.raw(`status in (${literals(JOB_BOARD_STATUSES)})`),
    ),
    /** Catalogue: readable by any signed-in User, written by ingest alone. */
    pgPolicy("job_boards_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    ...ingestPolicies("job_boards"),
  ],
);

export type JobBoardRow = typeof jobBoards.$inferSelect;
export type NewJobBoardRow = typeof jobBoards.$inferInsert;

/**
 * An Open role: one posting a company's board listed as open, with what the board said about it.
 *
 * A posting that stops being listed is closed by setting `closed_at`, never deleted — so the
 * Catalogue can still say a company was hiring last month, and so ingest needs no `DELETE` on
 * this table at all. That is half of why `rolodeck_ingest` gains nothing but select, insert and
 * update here; see docs/adr/0029 and docs/adr/0013.
 */
export const jobPostings = pgTable(
  "job_postings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    profileId: uuid("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    provider: text("provider").$type<JobBoardProvider>().notNull(),
    /** The board's own identifier for the posting. Half the natural key below. */
    externalId: text("external_id").notNull(),
    title: text("title").notNull(),
    /** As the board wrote it. Null where it stated none. */
    location: text("location"),
    employmentType: text("employment_type").$type<EmploymentType>().notNull(),
    /** What the board or the title says, per `jobPostingInputSchema`. Never inferred further. */
    isInternship: boolean("is_internship").notNull(),
    /** `isBayArea` in `lib/location/bay-area.ts`, on `location`. */
    isBayArea: boolean("is_bay_area").notNull(),
    url: text("url").notNull(),
    /** When the board says the posting was published, or null where it says nothing. */
    postedAt: timestamp("posted_at", { withTimezone: true }),
    /** When this run first saw the posting. Not touched when a later run sees it again. */
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * When the posting stopped being listed, or null while it is open. Cleared again if the
     * board lists it once more, which boards do: a role is pulled and re-posted.
     */
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "job_postings_provider_is_known",
      sql.raw(`provider in (${literals(JOB_BOARD_PROVIDERS)})`),
    ),
    check(
      "job_postings_employment_type_is_known",
      sql.raw(`employment_type in (${literals(EMPLOYMENT_TYPES)})`),
    ),
    /** The UI Ticket renders `url` as a link, as `news_items_url_is_http` guards for News. */
    check("job_postings_url_is_http", sql.raw("url ~ '^https?://'")),
    /**
     * The natural key the write path is idempotent on: one row per posting on a board, however
     * many runs read it. Globally rather than per Company Profile, because the board's id is
     * already unique to the board, and two Siblings sharing a board must not each store the
     * same posting.
     *
     * The consequence, deliberately taken: where Siblings do share a board — one company two
     * Sources found, each Company Profile naming the same website — a posting belongs to
     * whichever of them checked it most recently, and `profile_id` moves rather than the row
     * being duplicated. Nothing is closed by that move, because `recordBoardCheck` closes only
     * the postings of the Company Profile it is checking. Which Sibling holds it is the same
     * question the Watchlist and the News page already answer by collapsing Siblings on read,
     * per docs/adr/0024, and the Open roles UI Ticket answers it the same way.
     */
    uniqueIndex("job_postings_provider_external_id_idx").on(
      table.provider,
      table.externalId,
    ),
    /** The UI Ticket reads one company's open roles. */
    index("job_postings_profile_id_closed_at_idx").on(
      table.profileId,
      table.closedAt,
    ),
    pgPolicy("job_postings_select_catalogue", {
      for: "select",
      to: authenticatedRole,
      using: sql`true`,
    }),
    ...ingestPolicies("job_postings"),
  ],
);

export type JobPostingRow = typeof jobPostings.$inferSelect;

/**
 * A one-time backfill's name, and when it finished — nothing else ever reads or writes this
 * table but `scripts/backfill-plain-visible-text.ts`, over `MIGRATION_DATABASE_URL`, which logs
 * in as Supabase's own `postgres` and so bypasses RLS regardless. RLS is still enabled, with no
 * policy, per CLAUDE.md's rule that it is a backstop on every table rather than only where a
 * policy happens to be worth writing.
 *
 * This is what makes a backfill that cannot be a plain `.sql` migration — Ticket #453's rule
 * against reimplementing `plainVisibleText`'s hidden-node judgement in `plpgsql` — still run
 * exactly once rather than on every future deploy: `db:migrate` runs
 * `scripts/backfill-plain-visible-text.ts` after every `drizzle-kit migrate`, forever, so without
 * a durable marker it would rescan every Company Profile, News Article and News Item on every
 * deploy from now on. See `db/plain-visible-text-backfill.ts`.
 */
export const oneTimeBackfills = pgTable(
  "one_time_backfills",
  {
    name: text("name").primaryKey(),
    completedAt: timestamp("completed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [],
).enableRLS();
export type NewJobPostingRow = typeof jobPostings.$inferInsert;
