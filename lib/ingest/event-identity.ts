import { BAY_AREA_CITIES } from "../location/bay-area";

/**
 * Which `events` rows are the same Event, decided by the page they point at first and by their
 * title, start and venue second. The whole of docs/adr/0033's rules, as a pure function over
 * rows already read: it fetches nothing, writes nothing, and `db/events.ts` and `db/coverage.ts`
 * are what spend its answer.
 *
 * The write key is untouched. `persistEvents` is still idempotent on `(source, external_id)`
 * per docs/adr/0008, so each Source keeps its own row — its own **Listing** of the Event — with
 * its own provenance and its own re-runs. This is only what a reader is shown: one Event,
 * however many Listings there are of it.
 *
 * The cost this removes was named and accepted twice before it was paid: the `LUMA_CALENDARS`
 * comment in `lib/ingest/luma-calendar.ts` recorded that two calendars cross-listing one Event
 * is two Events in the Diary, and docs/adr/0030 left de-duplicating an Event that Cerebral
 * Valley and a Luma calendar both list out of scope. On 1 December 2026 the Diary showed "How to
 * train LLMs to beat frontier models" three times at 6:00 PM, and that is this file.
 */

/**
 * One `events` row as the identity rules read it. Every field comes straight off `events`, and
 * the rules read nothing else: no Attendance, no Source list and no clock, so the same rows give
 * the same answer in a test, in the Diary and in the coverage report.
 */
export type EventIdentityRow = {
  readonly id: string;
  readonly source: string;
  /** The Source's own identifier: a Luma JSON-LD `@id`, an iCalendar `UID`, a listed URL. */
  readonly externalId: string;
  readonly name: string;
  readonly startDate: string;
  /** `HH:MM` or `HH:MM:SS` in the Event's own local time. Null where the Source stated none. */
  readonly startTime: string | null;
  readonly location: string | null;
  readonly url: string;
};

/**
 * The rule that joined two Listings: the same canonical page, the same non-URL identifier, or
 * the same start with a compatible title and venue. Carried so the coverage report can say what
 * is holding a group together without naming the Event.
 */
export type EventJoinRule = "url" | "external-id" | "title+start+venue";

/** One join the rules made. `ids` is in id order, so a pair reads the same however it arrived. */
export type EventJoin = {
  readonly rule: EventJoinRule;
  readonly ids: readonly [string, string];
};

export type EventResolution = {
  /**
   * Every row's id, partitioned: one group per Event, each sorted, the groups ordered by their
   * first id. A row nothing joined is a group of one, because every Listing is a Listing of some
   * Event — the common case is an Event one Source listed once.
   */
  readonly groups: readonly string[][];
  /**
   * The pairwise joins behind `groups`, one per merge actually made. Not needed to show an
   * Event once; it is what lets a report count groups by the rule that joined them, in the way
   * `joinRuleOfGroup` does for Company Profiles.
   */
  readonly joins: readonly EventJoin[];
};

/**
 * An Event's URL or identifier reduced to the page it names: the scheme, the host lower-cased
 * with a leading `www.` gone, and the path with a trailing slash dropped. The query string and
 * the fragment go, which is what makes Cerebral Valley's
 * `https://www.meetup.com/foo/events/317300969?utm_source=cerebralvalley&…` and a bare
 * `https://meetup.com/foo/events/317300969/` one key.
 *
 * Null where the value is not an `http`/`https` URL at all — a Techmeme iCalendar `UID`, say —
 * so that a non-URL identifier is never compared against a URL. `resolveEvents` keys those
 * separately.
 *
 * The scheme is kept rather than folded away, per docs/adr/0033: `http` and `https` are
 * different keys here, and two Sources stating one page under two schemes are left to rule 2.
 * No Source we read states anything but `https`, and inventing an equivalence no Source asked
 * for is how a key stops meaning what it says.
 *
 * The path's own case is kept for the same reason: a host is case-insensitive and a path is not.
 */
export function canonicalEventUrl(value: string): string | null {
  const trimmed = value.trim();

  if (trimmed.length === 0) {
    return null;
  }

  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const host = parsed.host.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "");

  return `${parsed.protocol}//${host}${path}`;
}

/**
 * Whether a canonical URL names an Event rather than a website: it has a path. Techmeme's
 * conference feed states `URL:https://www.techmeme.com/` on every one of its `VEVENT`s — 148 of
 * them in `db/fixtures/techmeme-events.ics` — so without this, rule 1 would read a link to a news
 * site's front page as a claim that its whole feed is one Event.
 *
 * The same reasoning `identifyingHost` in `lib/ingest/company-identity.ts` applies to a Source
 * that links its own directory page instead of a company's site: a URL that names a website
 * states nothing about which Event this is. A path is the whole test, because no Event's own page
 * is a site root.
 *
 * It is not the whole defence; see `nonIdentifyingKeysOf`.
 */
function namesOneEvent(canonical: string | null): canonical is string {
  // A canonical key is `scheme://host` plus a path with no trailing slash, so a site's own front
  // page is exactly the one with nothing after the host.
  return canonical !== null && /^https?:\/\/[^/]+\/./.test(canonical);
}

/** Whether a canonical key names a page on Luma, which is the URL a group prefers to show. */
function isLumaPage(canonical: string | null): boolean {
  return (
    canonical !== null &&
    /^https?:\/\/(?:[a-z0-9-]+\.)*luma\.com(?:\/|$)/.test(canonical)
  );
}

/**
 * A title as the rules compare it: trimmed, case-folded, punctuation dropped and whitespace
 * collapsed to single spaces. Nothing else — no stop words, no stemming — because this is the
 * form two Sources stating the same title have to agree on exactly.
 */
export function normalisedEventTitle(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * The trailing phrases a title carries without them saying which Event it is: a Bay Area place,
 * or a word for the kind of gathering. Cerebral Valley's list and a Meetup page title the same
 * evening "Agentics Foundation San Francisco" and "Agentics Foundation Meetup", and what both
 * are about is the Agentics Foundation.
 *
 * Only ever stripped from the *end* of a title, so "SF Tech Week" keeps its "sf" and
 * "Panel: the state of inference" keeps its "panel". A leading word is part of what an Event is
 * called; a trailing one is how the lister dressed it.
 *
 * The places come from `BAY_AREA_CITIES` rather than from a second list here, so "near here"
 * has one answer in this codebase (`lib/location/bay-area.ts`). `sf` is the one spelling that
 * list does not hold, because it is not how any Source states a location.
 */
const EVENT_TYPE_PHRASES: readonly string[] = [
  "meetup",
  "meet up",
  "mixer",
  "happy hour",
  "after hours",
  "event",
  "session",
  "talk",
  "panel",
  "sf",
];

const DROPPED_TRAILING_PHRASES: ReadonlySet<string> = new Set([
  ...BAY_AREA_CITIES,
  ...EVENT_TYPE_PHRASES,
]);

/** The longest phrase in that set, in words: how far back a reduction has to look. */
const LONGEST_DROPPED_PHRASE = Math.max(
  ...[...DROPPED_TRAILING_PHRASES].map((phrase) => phrase.split(" ").length),
);

/**
 * A normalised title with its trailing places and gathering words dropped, repeatedly: "agentics
 * foundation san francisco" and "agentics foundation meetup" both reduce to
 * `agentics foundation`.
 *
 * Longest phrase first, so "san francisco" goes as one place rather than leaving "san" behind,
 * and never reduced to nothing: an Event actually called "Mixer" keeps its one word, because
 * dropping it would make it compatible with every title there is. That is the same guard
 * `reducedNameForm` in `lib/ingest/company-identity.ts` keeps, for the same reason.
 */
export function reducedEventTitle(name: string): string {
  const tokens = normalisedEventTitle(name).split(" ").filter(Boolean);

  /** Drops one trailing phrase, longest first. False where the title does not end in one. */
  const dropOnePhrase = (): boolean => {
    for (
      let words = Math.min(LONGEST_DROPPED_PHRASE, tokens.length - 1);
      words >= 1;
      words -= 1
    ) {
      if (DROPPED_TRAILING_PHRASES.has(tokens.slice(-words).join(" "))) {
        tokens.length -= words;
        return true;
      }
    }

    return false;
  };

  // Repeatedly: "founders mixer san francisco" drops the place, then the gathering.
  while (tokens.length > 1 && dropOnePhrase()) {
    /* empty */
  }

  return tokens.join(" ");
}

/**
 * Whether two titles could be the same Event's: equal once normalised, or — the case that
 * matters — equal or prefixed once reduced. "Agentics Foundation San Francisco" and "Agentics
 * Foundation Meetup" are compatible; "Agentics Foundation" and "Anthropic Dev Day" are not.
 *
 * Nothing fuzzier than that, per docs/adr/0033 and docs/adr/0008: no edit distance and no
 * embeddings. Two titles only ever meet this test alongside the same start and the same venue,
 * which is what makes a prefix safe enough to act on — on its own it would make one Event of
 * every "Office Hours" in the Bay Area.
 */
export function titlesAreCompatible(first: string, second: string): boolean {
  const firstNormalised = normalisedEventTitle(first);
  const secondNormalised = normalisedEventTitle(second);

  if (firstNormalised.length === 0 || secondNormalised.length === 0) {
    return false;
  }

  if (firstNormalised === secondNormalised) {
    return true;
  }

  const firstReduced = reducedEventTitle(first);
  const secondReduced = reducedEventTitle(second);

  if (firstReduced.length === 0 || secondReduced.length === 0) {
    return false;
  }

  return (
    firstReduced.startsWith(secondReduced) ||
    secondReduced.startsWith(firstReduced)
  );
}

/**
 * The venue as the rules compare it: trimmed, case-folded, whitespace collapsed. Null stays
 * null and only ever matches another null — a Source that stated no venue has not stated this
 * one, and Techmeme states none for anything.
 */
export function venueKey(location: string | null): string | null {
  const folded = location?.toLowerCase().replace(/\s+/g, " ").trim();

  return folded === undefined || folded.length === 0 ? null : folded;
}

/** A venue name — trimmed, case-folded, whitespace collapsed, a leading "the" dropped. */
function foldedVenueName(value: string): string {
  const folded = value.toLowerCase().replace(/\s+/g, " ").trim();

  return folded.startsWith("the ") ? folded.slice(4).trim() : folded;
}

/**
 * A Listing's own venue *name*, as opposed to `venueKey`'s whole address: the first
 * comma-separated segment of `location`, folded and with a leading "the" ignored. Null wherever
 * `venueKey` is, and also where the first segment alone is empty.
 *
 * This is what lets "Exploratorium" and "Exploratorium, Pier 15, San Francisco, CA" agree about
 * the venue even though they are not one `venueKey`: one Source states the room, the other
 * states the room and its street address, and both are stating the Exploratorium. `venueKey`
 * itself is unchanged, because rule 2's same-start bucket still needs the stricter, whole-string
 * equality it already has — Cerebral Valley repeating "San Francisco, CA" is exactly the case
 * that rule relies on a loose match *not* joining.
 */
function venueNameOf(location: string | null): string | null {
  if (location === null) {
    return null;
  }

  const folded = foldedVenueName(location.split(",")[0] ?? "");

  return folded.length === 0 ? null : folded;
}

/**
 * Whether two Listings' venues agree, for the date-only-joins-timed pass below: the same
 * `venueKey`, either silent, or — the case `venueKey` alone cannot see — the same venue *name*,
 * for a Source that states the room alone against one that states the room and its address.
 */
function venuesAgree(first: string | null, second: string | null): boolean {
  const firstKey = venueKey(first);
  const secondKey = venueKey(second);

  if (firstKey === null || secondKey === null || firstKey === secondKey) {
    return true;
  }

  const firstName = venueNameOf(first);
  return firstName !== null && firstName === venueNameOf(second);
}

/**
 * A title with one trailing venue mention dropped: "at <venue>", "at the <venue>", "@ <venue>",
 * " - <venue>" or " | <venue>", where `<venue>` is this same Listing's own venue name
 * (`venueNameOf`). "LangChain Presents: Engineering Persistent Agents at the Exploratorium" at
 * location "Exploratorium, Pier 15, San Francisco, CA" reduces to "LangChain Presents:
 * Engineering Persistent Agents" — the title a Luma page states for the same evening.
 *
 * An arbitrary trailing "at Somewhere" that is not this Listing's own venue is left alone: the
 * rule only drops a suffix this Listing's own `location` corroborates, never a guess at what
 * looks like a venue mention. Where `location` is null there is nothing to corroborate against,
 * so the title is returned unchanged.
 *
 * "at the <venue>" needs no separate case: the separator checked for is " at ", and
 * `foldedVenueName` on the captured remainder drops its own leading "the" the same way
 * `venueNameOf` does, so "at the Exploratorium" and "at Exploratorium" both compare against
 * "exploratorium".
 */
export function titleWithVenueSuffixDropped(
  name: string,
  location: string | null,
): string {
  const venue = venueNameOf(location);

  if (venue === null) {
    return name;
  }

  const folded = name.toLowerCase();

  for (const separator of VENUE_SUFFIX_SEPARATORS) {
    const at = folded.lastIndexOf(separator);

    if (at === -1) {
      continue;
    }

    if (foldedVenueName(name.slice(at + separator.length)) === venue) {
      return name.slice(0, at);
    }
  }

  return name;
}

const VENUE_SUFFIX_SEPARATORS: readonly string[] = [
  " at ",
  " @ ",
  " - ",
  " | ",
];

/**
 * Whether two Listings' titles are compatible once each one's own trailing venue mention is
 * dropped first, through `titleWithVenueSuffixDropped`. The venue-aware variant `resolveEvents`
 * uses wherever a Listing's `location` is available to check a suffix against: the null-venue
 * pass #474 added and the date-only-joins-timed pass this adds. Plain `titlesAreCompatible` is
 * left as it is for rule 2's own same-venue bucket, which already requires an exact `venueKey`
 * match and so never needed a location-aware suffix rule to begin with.
 */
function venueAwareTitlesAreCompatible(
  first: EventIdentityRow,
  second: EventIdentityRow,
): boolean {
  return titlesAreCompatible(
    titleWithVenueSuffixDropped(first.name, first.location),
    titleWithVenueSuffixDropped(second.name, second.location),
  );
}

/**
 * The start as the rules compare it: the calendar date and, where the Source stated one, the
 * clock time trimmed to the minute. A missing start time matches another missing start time and
 * nothing else, so a Techmeme all-day listing is never joined to a Luma 6:00 PM one on the
 * strength of the day alone.
 */
function startKey(row: EventIdentityRow): string {
  return `${row.startDate}T${row.startTime === null ? "" : row.startTime.slice(0, 5)}`;
}

/**
 * Union-find over row ids, the lowest id in a group always its root, so the answer does not
 * depend on the order the joins happened in.
 *
 * Simpler than the `Groups` class in `lib/ingest/company-identity.ts`, which carries an
 * invariant — two different website hosts are never one company — that has no counterpart here:
 * two Listings stating two different pages are exactly what this file exists to join, since a
 * Luma page and an AWS page can be two statements of one evening.
 */
class Groups {
  private readonly parents = new Map<string, string>();

  add(id: string): void {
    if (!this.parents.has(id)) {
      this.parents.set(id, id);
    }
  }

  find(id: string): string {
    const parent = this.parents.get(id) ?? id;

    if (parent === id) {
      return id;
    }

    const root = this.find(parent);
    this.parents.set(id, root);
    return root;
  }

  /** Joins two groups. False where they were already one, which is not a join to report. */
  union(first: string, second: string): boolean {
    const a = this.find(first);
    const b = this.find(second);

    if (a === b) {
      return false;
    }

    // The lower id wins, so a group's root depends on its members and not on the order the
    // unions happened in.
    this.parents.set(a < b ? b : a, a < b ? a : b);
    return true;
  }

  partition(): string[][] {
    const groups = new Map<string, string[]>();

    for (const id of this.parents.keys()) {
      const root = this.find(id);
      groups.set(root, [...(groups.get(root) ?? []), id]);
    }

    return [...groups.values()]
      .map((group) => [...group].sort())
      .sort((first, second) => first[0]!.localeCompare(second[0]!));
  }
}

const byId = (first: EventIdentityRow, second: EventIdentityRow) =>
  first.id < second.id ? -1 : first.id > second.id ? 1 : 0;

/**
 * Rows bucketed by a key, each bucket in id order, the buckets in key order, and the buckets of
 * one row dropped: there is nothing to join in them. Ordered both ways so that two shuffles of
 * one input enumerate the same pairs in the same order.
 */
function bucketsOf(
  rows: readonly EventIdentityRow[],
  keysOf: (row: EventIdentityRow) => readonly string[],
): [string, EventIdentityRow[]][] {
  const buckets = new Map<string, EventIdentityRow[]>();

  for (const row of [...rows].sort(byId)) {
    for (const key of keysOf(row)) {
      buckets.set(key, [...(buckets.get(key) ?? []), row]);
    }
  }

  return [...buckets.entries()]
    .filter(([, bucket]) => bucket.length > 1)
    .sort(([first], [second]) => first.localeCompare(second));
}

/**
 * The join keys one row states under rule 1: the canonical page its `url` names, the canonical
 * page a URL-shaped `externalId` names, and — only where that identifier is not a URL at all — the
 * identifier itself, trimmed and case-folded. A set, so a row that states one page as both its
 * `url` and its `externalId` states that key once and `nonIdentifyingKeysOf` does not read it as a
 * repeat.
 *
 * The two kinds are prefixed apart so a non-URL identifier is never compared against a page: per
 * docs/adr/0033 a Techmeme `UID` and a Luma page are different sorts of claim, and a Source
 * stating `https://luma.com/skwlv4im` as text is still stating that page.
 */
function rule1KeysOf(row: EventIdentityRow): string[] {
  const keys = new Set<string>();
  const url = canonicalEventUrl(row.url);
  const external = canonicalEventUrl(row.externalId);

  for (const page of [url, external]) {
    if (namesOneEvent(page)) {
      keys.add(`page\u0000${page}`);
    }
  }

  if (external === null && row.externalId.trim().length > 0) {
    keys.add(`id\u0000${row.externalId.trim().toLowerCase()}`);
  }

  return [...keys].sort();
}

/**
 * The rule 1 keys that cannot name one Event, because some Source states the same key for more
 * than one of its own Listings. `(source, external_id)` is unique, so two rows of one Source are
 * two Events as far as that Source is concerned — and a Source that states one key on both of them
 * is stating an index, or a label, rather than which Event this is.
 *
 * The backstop to `namesOneEvent`, which only catches a site's front page. Techmeme's feed states
 * exactly that, but an `.ics` feed stating `https://example.com/events` on every `VEVENT` would
 * pass the path test and merge a whole Source into one Event, and per CLAUDE.md scraped data is
 * hostile: a Source whose shape makes a rule meaningless has to be refused by the rule rather
 * than trusted not to arrive.
 *
 * Every key rule 1 joins on is weighed, not just the one off `url`, because rule 1 treats them
 * alike and so a hostile or malformed Source can break any of them the same way. A feed whose
 * JSON-LD `@id` is its own listing page on every Event states one page as `externalId` while its
 * `url`s differ; a feed whose `UID` is a constant, or two of whose `UID`s differ only in case or
 * surrounding space — which the unique index permits and this key folds together — states one
 * identifier for two Events. None of those says which Event a row is, and the guard that reads
 * only `url` would miss all of them.
 *
 * Read off the rows given, so a reader's filtered Diary and the whole-table report can in
 * principle disagree about whether a key identifies. Both answers are safe: refusing a key
 * leaves its Listings to rule 2, which is where everything a page does not identify already
 * goes.
 */
function nonIdentifyingKeysOf(
  rows: readonly EventIdentityRow[],
): ReadonlySet<string> {
  const statedBy = new Map<string, Map<string, number>>();

  for (const row of rows) {
    for (const key of rule1KeysOf(row)) {
      const sources = statedBy.get(key) ?? new Map<string, number>();
      sources.set(row.source, (sources.get(row.source) ?? 0) + 1);
      statedBy.set(key, sources);
    }
  }

  return new Set(
    [...statedBy.entries()]
      .filter(([, sources]) => [...sources.values()].some((seen) => seen > 1))
      .map(([key]) => key),
  );
}

/**
 * Which of `rows` are the same Event. Deterministic: the same rows in any order give the same
 * groups and the same joins, because every bucket is enumerated in key order, every pair within
 * one in id order, and a group's root is always its lowest id.
 * `lib/ingest/event-identity.test.ts` shuffles a fixture twenty times and holds it to that.
 *
 * The rules, in the order docs/adr/0033 states them:
 *
 * 1. **The same canonical page is the same Event.** Both `url` and a `externalId` that is a URL
 *    are canonicalised by `canonicalEventUrl`, and two rows sharing any one of those keys are
 *    joined — which is how a Luma calendar's `@id` of `https://luma.com/skwlv4im` meets Cerebral
 *    Valley's `url` for the same page. A non-URL `externalId` is a key of its own, compared only
 *    against other non-URL `externalId`s. A URL that names a website rather than an Event is no
 *    key at all, and neither is any key one Source repeats across its own Listings: see
 *    `namesOneEvent` and `nonIdentifyingKeysOf`, which is what keeps Techmeme's feed — every
 *    `VEVENT` of which links `https://www.techmeme.com/` — from reading as one Event.
 * 2. **Otherwise the same start, with a compatible title and the same venue, is the same Event.**
 *    `startKey`, `venueKey` and `titlesAreCompatible` are the whole of it. A Listing that states
 *    no venue at all is a special case of "the same venue": it is joined to a Listing of the same
 *    start and a compatible title however that other Listing's venue reads, because a Source that
 *    said nothing about where has not stated a *different* venue — it has stated none, which is
 *    the one thing every stated venue is compatible with. Two Listings that both state no venue
 *    are still only ever compared against each other through this same rule, not against a third
 *    with a venue neither of them named. A null-venue Listing that is title-compatible with two
 *    Listings whose stated venues resolve to two different Events is joined to neither: joining
 *    both would merge those two Events through the null one, which is two different, stated
 *    venues joined on the strength of a title match with a third row rather than with each other
 *    — the comparison rule 3 refuses. A Listing with no stated *time* gets the same treatment
 *    against the Listings of its own calendar date that state one, through `venuesAgree` and
 *    `venueAwareTitlesAreCompatible` rather than `venueKey` and `titlesAreCompatible` directly —
 *    see Ticket #482 — and is joined to neither of two differently-timed Listings for the same
 *    bridging reason.
 * 3. **Never the start and the venue alone.** Cerebral Valley states "San Francisco, CA" for
 *    nearly everything, and two different Events can start at the same minute in one city, so a
 *    bucket of rows sharing a start and a venue is not a group — only the pairs within it whose
 *    titles agree are joined. That still holds where one side's venue is null: a null venue joins
 *    a stated one only where the titles agree too, and only where it does not bridge two stated
 *    venues that were never themselves compared.
 */
export function resolveEvents(
  rows: readonly EventIdentityRow[],
): EventResolution {
  const groups = new Groups();
  const joins: EventJoin[] = [];

  for (const row of rows) {
    groups.add(row.id);
  }

  const join = (
    rule: EventJoinRule,
    first: EventIdentityRow,
    second: EventIdentityRow,
  ) => {
    if (groups.union(first.id, second.id)) {
      const ids: readonly [string, string] =
        first.id < second.id ? [first.id, second.id] : [second.id, first.id];
      joins.push({ rule, ids });
    }
  };

  const nonIdentifying = nonIdentifyingKeysOf(rows);

  // Rule 1: the page, because a URL is a Source saying which Event this is, where a title is
  // only a Source saying what it is called.
  for (const [key, bucket] of bucketsOf(rows, (row) =>
    rule1KeysOf(row).filter((candidate) => !nonIdentifying.has(candidate)),
  )) {
    const rule: EventJoinRule = key.startsWith("page\u0000")
      ? "url"
      : "external-id";

    // Joined to the bucket's first row rather than pairwise across it: the bucket is one Event
    // by this key, so `bucket.length - 1` joins is the whole of what happened, and reporting
    // every pair would count one agreement many times.
    for (const row of bucket.slice(1)) {
      join(rule, bucket[0]!, row);
    }
  }

  // Rule 2, for the Listings no page agrees about: the same evening in the same place, called
  // close enough to the same thing.
  for (const [, bucket] of bucketsOf(rows, (row) => {
    const venue = venueKey(row.location);
    return [`${startKey(row)}\u0000${venue ?? "\u0000"}`];
  })) {
    for (let i = 0; i < bucket.length; i += 1) {
      for (let j = i + 1; j < bucket.length; j += 1) {
        const first = bucket[i]!;
        const second = bucket[j]!;

        if (titlesAreCompatible(first.name, second.name)) {
          join("title+start+venue", first, second);
        }
      }
    }
  }

  // Rule 2's null-venue case: a Listing that stated no venue is not in any bucket above but its
  // own, so it never meets a Listing that stated one there. It still joins one, at the same
  // start and a compatible title, because a Source silent about where is not a Source stating a
  // different place — but only where every title-compatible, venue-stating Listing at that start
  // already resolves to the same Event by the rules above. Two *different* stated venues were
  // never compared to each other — that comparison is exactly what rule 3 refuses — so a null
  // Listing that is title-compatible with both must not become the bridge that joins them
  // anyway. Where that happens, the null Listing is left out of both rather than guessed into
  // one.
  for (const [, bucket] of bucketsOf(rows, (row) => [startKey(row)])) {
    const withoutVenue = bucket.filter(
      (row) => venueKey(row.location) === null,
    );
    const withVenue = bucket.filter((row) => venueKey(row.location) !== null);

    for (const first of withoutVenue) {
      const compatible = withVenue.filter((second) =>
        venueAwareTitlesAreCompatible(first, second),
      );
      const roots = new Set(compatible.map((second) => groups.find(second.id)));

      if (roots.size === 1) {
        join("title+start+venue", first, compatible[0]!);
      }
    }
  }

  // Rule 2's date-only case: a Listing with no stated time has no `startTime` to put in
  // `startKey`, so it is never in a bucket above with a Listing that stated one — the LangChain
  // pair this Ticket (#482) was opened about, a 6:00 PM Luma page and a date-only listing of the
  // same evening at the Exploratorium. It still joins a timed Listing on the same calendar date,
  // where the venues agree (`venuesAgree`, which is `venueKey` equality or either silent, widened
  // for a venue name an address corroborates — see `venueNameOf`) and the titles are compatible
  // once each one's own trailing venue mention is dropped, because a Source silent about when
  // today is not stating a *different* minute — but, for the same reason the null-venue pass
  // above guards itself, only where every such candidate already resolves to the same Event. Two
  // different stated times — a 6:00 PM session and an 8:00 PM one sharing a title and a venue —
  // are two different Events rule 2's own bucket above already left apart, and a date-only
  // Listing compatible with both must not become the bridge that joins them anyway.
  for (const [, bucket] of bucketsOf(rows, (row) => [row.startDate])) {
    const dateOnly = bucket.filter((row) => row.startTime === null);
    const timed = bucket.filter((row) => row.startTime !== null);

    for (const first of dateOnly) {
      const compatible = timed.filter(
        (second) =>
          venuesAgree(first.location, second.location) &&
          venueAwareTitlesAreCompatible(first, second),
      );
      const roots = new Set(compatible.map((second) => groups.find(second.id)));

      if (roots.size === 1) {
        join("title+start+venue", first, compatible[0]!);
      }
    }
  }

  return { groups: groups.partition(), joins };
}

/**
 * One Listing as a reader is shown it: the identity fields, the two further nullable fields the
 * fill rule reaches, and how many Attendances the row holds. Generic over whatever else a
 * caller's row carries, so the Diary can keep its `important` and its Kept companies on it.
 */
export type ShownEventListing = {
  readonly id: string;
  readonly source: string;
  readonly externalId: string;
  readonly name: string;
  readonly startDate: string;
  readonly startTime: string | null;
  readonly endDate: string | null;
  readonly location: string | null;
  readonly url: string;
  /** Every Attendance stated at this Listing, Kept or not. The tie-break below reads it. */
  readonly attendances: number;
};

/**
 * The Listing of a group a reader is shown, per docs/adr/0033: the one on `luma.com` where the
 * group holds one, then the one holding the most Attendances, then the lowest id.
 *
 * Luma first because a Luma page is the Event's own page — it states the hosts
 * `lib/ingest/luma-event-hosts.ts` reads, and it is where a reader goes to register — whereas a
 * curated list's own copy of the title and the venue is a summary of it. Attendances next
 * because a Listing that matched the Catalogue is the one this product can say most about. The
 * lowest id last, so a group with neither answer still reads the same way on every run.
 */
export function orderedByPreference<T extends ShownEventListing>(
  group: readonly T[],
): T[] {
  return [...group].sort((first, second) => {
    const luma =
      Number(isLumaPage(canonicalEventUrl(second.url))) -
      Number(isLumaPage(canonicalEventUrl(first.url)));

    if (luma !== 0) {
      return luma;
    }

    if (first.attendances !== second.attendances) {
      return second.attendances - first.attendances;
    }

    return first.id < second.id ? -1 : first.id > second.id ? 1 : 0;
  });
}

/** The first of `orderedByPreference`: the Listing the group is shown as. */
export function preferredListing<T extends ShownEventListing>(
  group: readonly T[],
): T {
  return orderedByPreference(group)[0]!;
}

/**
 * The group as one Event: the preferred Listing, with each blank filled from the next Listing
 * that states the field, in preference order. The same rule a dealt card's Siblings follow in
 * `db/deck.ts` — the chosen row's own value wins, and only a blank is filled — so a reader never
 * sees two Sources' values for one field blended.
 *
 * `name` and `url` are `not null` on `events`, so today the fill only ever reaches `start_time`,
 * `end_date` and `location`. It is written for all of them anyway, because the rule is about
 * what a reader is shown and not about which columns happen to be nullable this month.
 */
export function collapseEventGroup<T extends ShownEventListing>(
  group: readonly T[],
): T {
  const [chosen, ...rest] = orderedByPreference(group);

  if (chosen === undefined) {
    throw new Error("collapseEventGroup was given no Listings");
  }

  if (rest.length === 0) {
    return chosen;
  }

  const filled = <K extends "startTime" | "endDate" | "location">(
    field: K,
  ): T[K] => {
    if (chosen[field] !== null) {
      return chosen[field];
    }

    const stating = rest.find((listing) => listing[field] !== null);
    return stating === undefined ? chosen[field] : stating[field];
  };

  return {
    ...chosen,
    startTime: filled("startTime"),
    endDate: filled("endDate"),
    location: filled("location"),
  };
}

/**
 * How much duplication a set of Listings holds, for the coverage report: the groups of two or
 * more, and the extra rows those groups carry. Aggregates only, with no id, title or URL in the
 * answer — the report never names an Event. See `docs/coverage.md`.
 */
export function countDuplicateEvents(rows: readonly EventIdentityRow[]): {
  readonly groups: number;
  readonly rows: number;
} {
  const duplicated = resolveEvents(rows).groups.filter(
    (group) => group.length > 1,
  );

  return {
    groups: duplicated.length,
    rows: duplicated.reduce((extra, group) => extra + group.length - 1, 0),
  };
}
