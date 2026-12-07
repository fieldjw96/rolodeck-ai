import type { Sector } from "../../db/profile-input";
import {
  nameKeyOfText,
  normaliseWebsiteHost,
} from "../ingest/luma-event-hosts";

/**
 * How strongly one Event relates to one reader's Watchlist, computed fresh on every Diary read
 * and stored nowhere — no migration, no column, and never an Attendance, which CONTEXT.md is
 * clear is a Source's own statement and never inferred. Part 1 of 3 of Ticket #457: the UI that
 * acts on this tier is part 2.
 *
 * Four tiers, strongest first:
 * - **confirmed**: a Kept company has a stored Attendance at the Event — a Source stated it
 *   hosts or presents. Today's `important`.
 * - **possible**: no Attendance, but the Event's title or link names a Kept company.
 * - **loose**: no Kept company named, but an attending company (Kept or not) is in a Sector the
 *   reader cares about.
 * - **none**: nothing above holds.
 *
 * An Event gets the single strongest tier that applies; `classifyEventRelevance` is the whole
 * of that decision.
 */
export const RELEVANCE_TIERS = [
  "confirmed",
  "possible",
  "loose",
  "none",
] as const;

export type RelevanceTier = (typeof RELEVANCE_TIERS)[number];

/** What backs one entry in `EventRelevance.matched`: which rule found the company. */
export type RelevanceEvidence =
  "attendance" | "title" | "venue" | "link" | "slug" | "sector";

export type RelevanceMatch = {
  readonly company: string;
  readonly evidence: RelevanceEvidence;
};

export type EventRelevance = {
  readonly tier: RelevanceTier;
  readonly matched: readonly RelevanceMatch[];
};

/**
 * One Event as `classifyEventRelevance` reads it, Listings already collapsed per docs/adr/0033:
 * `keptAttendees` and `attendees` are each unioned and de-duplicated across every Listing of the
 * Event before this is built, so the Event is classed once rather than once per Listing.
 */
export type RelevanceEvent = {
  /** The title a reader is shown — what the Possible tier's title rule reads. */
  readonly name: string;
  /** The link a reader is shown — what the Possible tier's host and slug rules read. */
  readonly url: string;
  /** The venue a reader is shown — what the Possible tier's venue rule reads. Null where the
   * Source stated none. */
  readonly location: string | null;
  /**
   * The reader's Kept companies with a stored Attendance at the Event — today's `important`
   * and `keptCompanies` in `db/events.ts`'s `readDiary`, by the same Kept semantics: newest
   * decision, Siblings via `sameCompany`, an Archived attendee excluded.
   */
  readonly keptAttendees: readonly string[];
  /** Every Company Profile with a stored Attendance at the Event, Kept or not, not Archived. */
  readonly attendees: readonly RelevanceAttendee[];
};

export type RelevanceAttendee = {
  readonly name: string;
  readonly sector: Sector;
};

/**
 * One of the reader's Kept companies, as the Possible and Loose tiers need it: the name a
 * title, venue or slug might state, the distinctive words of that name
 * (`distinctiveNameWordsOf`, precomputed once per `readDiary` call rather than once per Event —
 * see `db/events-scale.test.ts` and Ticket #470), the website host a link might state, and the
 * Sector the Loose tier reads. Siblings already collapsed — one entry per company, the
 * Watchlist's own rule for which Sibling stands for a company whose Keep was recorded against
 * one that is now Archived.
 */
export type RelevanceKeptCompany = {
  readonly name: string;
  readonly nameKey: string;
  readonly distinctiveNameWords: readonly string[];
  readonly websiteHost: string | null;
  readonly sector: Sector;
};

/** The two `user_profiles` fields the Loose tier reads. */
export type RelevanceUserProfile = {
  readonly sectors: readonly Sector[];
  readonly excludedSectors: readonly Sector[];
};

/**
 * Hosts an Event's own page is read off of — a curated list's platform, never a company's own
 * site — so a Kept company's website can never equal one of these by coincidence of the Event
 * having been listed there, and so the slug rule below only ever reads a platform's own path.
 * The five hosts docs/adr/0030 and docs/adr/0033 name as the Sources this product reads Events
 * from, plus the other listing platforms Ticket #470 found Events linked from: `lu.ma` (Luma's
 * own short host, distinct from `luma.com`), Partiful, Sessionize, Splash and Cvent.
 *
 * Eventbrite's country hosts (`eventbrite.co.uk`, `eventbrite.de`, and the like) are matched by
 * `isPlatformHost` below rather than listed here one by one, since Eventbrite has one per
 * market and the set would otherwise need updating for each.
 */
const PLATFORM_EVENT_HOSTS: ReadonlySet<string> = new Set([
  "luma.com",
  "lu.ma",
  "eventbrite.com",
  "meetup.com",
  "builder.aws.com",
  "techmeme.com",
  "partiful.com",
  "sessionize.com",
  "splashthat.com",
  "cvent.com",
]);

/** Any of Eventbrite's country hosts, `eventbrite.` followed by any TLD. */
const EVENTBRITE_HOST_PATTERN = /^eventbrite\./;

/** Whether `host` is a listing platform's own host, never a company's site. */
function isPlatformHost(host: string): boolean {
  return PLATFORM_EVENT_HOSTS.has(host) || EVENTBRITE_HOST_PATTERN.test(host);
}

/**
 * Common English or tech words short enough to be a company's whole name and nothing else: a
 * title, venue or slug that happens to use one of these words is not a statement that the
 * company is there. `nameKeyOfText`-folded, so the comparison reads a Kept company's
 * *distinctive* name (see `distinctiveNameWordsOf` below) the same way `namesAppearIn` does.
 */
const COMMON_NAME_STOPLIST: ReadonlySet<string> = new Set(
  ["Scale", "Ramp", "Mercury", "Open", "Notion"].map(nameKeyOfText),
);

/** The shortest a Kept company's distinctive name may be and still be read out of a title, a
 * venue or a slug. Below this, a name is too short to be anything but a coincidence. */
const MIN_MATCHABLE_NAME_LENGTH = 5;

/**
 * Leading and trailing words a company's own name carries that say nothing about its identity:
 * an article, or a generic or legal suffix. Stripping them is what lets "Cognition AI" be read
 * out of "Cognition x Windsurf Demo Night" and "Scale AI" still be blocked by the stoplist under
 * its distinctive name "Scale", per Ticket #470. `nameKeyOfText`-folded, matching how
 * `distinctiveNameWordsOf` below reads a company's own words.
 */
const LEADING_NAME_WORD = nameKeyOfText("The");
const GENERIC_NAME_SUFFIXES: ReadonlySet<string> = new Set(
  [
    "Inc",
    "LLC",
    "Ltd",
    "Corp",
    "Co",
    "Labs",
    "AI",
    "Technologies",
    "Technology",
    "Systems",
    "HQ",
  ].map(nameKeyOfText),
);

/**
 * `text`'s words, case-folded and with punctuation stripped to whitespace: the form title and
 * company-name phrase matching compares. `nameKeyOfText` first, so the two share the same
 * case-fold and whitespace-collapse as every other name comparison in this codebase; the
 * further punctuation strip is this rule's own, since a title's "Acme Robotics: Demo Night"
 * must still be read as the four words it is.
 */
function wordsOf(text: string): string[] {
  return nameKeyOfText(text)
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/**
 * Whether `phrase` appears in `words` as a contiguous, whole-word run. Never a token of a
 * longer word, because both sides are already split into whole words; never a subset of a
 * longer Kept name, because `phrase` here is the Kept name's own full word list and nothing
 * shorter is ever tried.
 */
function containsPhrase(
  words: readonly string[],
  phrase: readonly string[],
): boolean {
  if (phrase.length === 0 || phrase.length > words.length) {
    return false;
  }

  for (let start = 0; start + phrase.length <= words.length; start += 1) {
    if (phrase.every((word, offset) => words[start + offset] === word)) {
      return true;
    }
  }

  return false;
}

/**
 * `companyName` reduced to the words that actually identify it: a leading "The" and any number
 * of trailing `GENERIC_NAME_SUFFIXES` dropped, so "Cognition AI" reduces to "Cognition" and
 * "Foo Technologies Inc" to "Foo". Empty where nothing is left — a name that is itself only
 * generic words matches nothing, per Ticket #470's Acceptance Criteria.
 *
 * `.`/`-`/space variants of the same name are already equal here: `wordsOf` folds every
 * separator to whitespace before this ever sees the words, so "Acme.ai", "Acme-AI" and "Acme AI"
 * all reduce to the one word "Acme" before the suffix strip runs.
 *
 * Exported so `db/events.ts` can precompute it once per Kept company per `readDiary` call,
 * rather than `possibleMatch` recomputing it once per company per Event.
 */
export function distinctiveNameWordsOf(companyName: string): string[] {
  let words = wordsOf(companyName);

  if (words[0] === LEADING_NAME_WORD) {
    words = words.slice(1);
  }

  while (
    words.length > 0 &&
    GENERIC_NAME_SUFFIXES.has(words[words.length - 1]!)
  ) {
    words = words.slice(0, -1);
  }

  return words;
}

/**
 * Whether a company's distinctive name (`distinctiveNameWordsOf`) may ever be read out of a
 * title, a venue or a slug: it has to reduce to something, that something has to clear
 * `MIN_MATCHABLE_NAME_LENGTH`, and it has to be off `COMMON_NAME_STOPLIST`. The link rule does
 * not call this — see `possibleMatch` below.
 */
function distinctiveNameIsMatchable(
  distinctiveWords: readonly string[],
): boolean {
  if (distinctiveWords.length === 0) {
    return false;
  }

  const key = distinctiveWords.join(" ");
  return (
    key.length >= MIN_MATCHABLE_NAME_LENGTH && !COMMON_NAME_STOPLIST.has(key)
  );
}

/** Whether `companyWords` (a distinctive name) appears in `text`, by the title and venue rules'
 * shared word-matching. */
function namesAppearIn(text: string, companyWords: readonly string[]): boolean {
  return containsPhrase(wordsOf(text), companyWords);
}

/**
 * The host `url` names, for the Possible tier's link rule — or null where it is not a host this
 * rule may ever match: `url` names no host at all, or it names a listing platform's own host
 * (`isPlatformHost`), which is the Event's own page and never a statement about who is
 * attending.
 */
function matchableHostOf(url: string): string | null {
  const host = normaliseWebsiteHost(url);
  return host === null || isPlatformHost(host) ? null : host;
}

/**
 * Whether `host` is a Kept company's own website host, or a subdomain of it — `events.acme.com`
 * is still Acme's own site. Never the other way around: a company stating `acme.com` is not
 * matched by an Event hosted at some unrelated parent domain.
 */
function isHostOrSubdomainOf(host: string, companyHost: string): boolean {
  return host === companyHost || host.endsWith(`.${companyHost}`);
}

/**
 * The company a platform Event's own slug names, for the Possible tier's slug rule: the first
 * path segment of `url`, split on hyphens into words — `luma.com/cognition-demo-day` reads as
 * "cognition", "demo", "day" — matched against `companyWords` the same whole-word way the title
 * and venue rules are. Only tried on a listing platform's own host (`isPlatformHost`): a
 * company's own site's path is not a statement anybody curated, so it is never read as one.
 */
function slugNames(url: string, companyWords: readonly string[]): boolean {
  const host = normaliseWebsiteHost(url);

  if (host === null || !isPlatformHost(host)) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const firstSegment = parsed.pathname.split("/").filter(Boolean)[0];
  return (
    firstSegment !== undefined &&
    namesAppearIn(firstSegment.replace(/-/g, " "), companyWords)
  );
}

/**
 * The Possible-tier match for one Kept company against one Event, or null where none of the
 * tier's four rules holds.
 *
 * The host rule is checked first and is never gated by the name rules' length or stoplist
 * checks — a website host is never read out of a title, venue or slug, so a short or common
 * company name is no weaker evidence there than a long, distinctive one. The stoplist's own
 * effect is exactly to make a common name's *title*, *venue* and *slug* evidence conditional on
 * the host also agreeing, so once the host has already matched, the company counts regardless
 * of what list its name is on. Title, venue and slug are then tried in that order against the
 * same distinctive name, so a company matching more than one of them is still listed once,
 * deterministically, under the strongest of the three that held.
 */
function possibleMatch(
  event: RelevanceEvent,
  company: RelevanceKeptCompany,
): RelevanceMatch | null {
  const eventHost = matchableHostOf(event.url);

  if (
    company.websiteHost !== null &&
    eventHost !== null &&
    isHostOrSubdomainOf(eventHost, company.websiteHost)
  ) {
    return { company: company.name, evidence: "link" };
  }

  const distinctiveWords = company.distinctiveNameWords;

  if (!distinctiveNameIsMatchable(distinctiveWords)) {
    return null;
  }

  if (namesAppearIn(event.name, distinctiveWords)) {
    return { company: company.name, evidence: "title" };
  }

  if (
    event.location !== null &&
    namesAppearIn(event.location, distinctiveWords)
  ) {
    return { company: company.name, evidence: "venue" };
  }

  if (slugNames(event.url, distinctiveWords)) {
    return { company: company.name, evidence: "slug" };
  }

  return null;
}

/**
 * The Sectors the Loose tier cares about: the reader's Kept companies' own Sectors, union their
 * stated `user_profiles.sectors`, minus whatever they excluded. `other` never counts — it is the
 * honest answer for a company nothing else fits, never a preference to rank Events by.
 */
function looseSectorsOf(
  keptCompanies: readonly RelevanceKeptCompany[],
  userProfile: RelevanceUserProfile,
): ReadonlySet<Sector> {
  const sectors = new Set<Sector>([
    ...keptCompanies.map((company) => company.sector),
    ...userProfile.sectors,
  ]);

  sectors.delete("other");

  for (const excluded of userProfile.excludedSectors) {
    sectors.delete(excluded);
  }

  return sectors;
}

/**
 * Classifies one Event by how it relates to one reader's Watchlist. Pure — nothing here reads
 * the database or writes one — and the whole of Ticket #457's tiering rule: the single strongest
 * tier that applies, checked in order so a stronger tier's match never also appears under a
 * weaker one.
 *
 * `keptCompanies` is read once per `readDiary` call and passed to every Event, rather than
 * queried per Event: the cost of this function is one pass over the Kept set per Event call, in
 * memory, and never a database round trip. At Catalogue scale — hundreds of Events, a hundred
 * Kept companies — that is tens of thousands of in-memory comparisons, not tens of thousands of
 * queries.
 */
export function classifyEventRelevance(
  event: RelevanceEvent,
  keptCompanies: readonly RelevanceKeptCompany[],
  userProfile: RelevanceUserProfile,
): EventRelevance {
  if (event.keptAttendees.length > 0) {
    return {
      tier: "confirmed",
      matched: event.keptAttendees.map((company) => ({
        company,
        evidence: "attendance",
      })),
    };
  }

  const possible = keptCompanies
    .map((company) => possibleMatch(event, company))
    .filter((match): match is RelevanceMatch => match !== null);

  if (possible.length > 0) {
    return { tier: "possible", matched: possible };
  }

  const careSectors = looseSectorsOf(keptCompanies, userProfile);
  const loose: RelevanceMatch[] = event.attendees
    .filter(
      (attendee) =>
        attendee.sector !== "other" && careSectors.has(attendee.sector),
    )
    .map((attendee) => ({ company: attendee.name, evidence: "sector" }));

  if (loose.length > 0) {
    return { tier: "loose", matched: loose };
  }

  return { tier: "none", matched: [] };
}
