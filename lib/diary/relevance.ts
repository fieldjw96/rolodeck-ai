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
export type RelevanceEvidence = "attendance" | "title" | "link" | "sector";

export type RelevanceMatch = {
  readonly company: string;
  readonly evidence: RelevanceEvidence;
  /** The Sector that qualified a `sector`-evidence match, for a reader-facing "Same Sector:
   * <label>" reason. Present exactly when `evidence` is `sector`. */
  readonly sector?: Sector;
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
  /** The link a reader is shown — what the Possible tier's host rule reads. */
  readonly url: string;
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
 * title or a link might state, the website host a link might state, and the Sector the Loose
 * tier reads. Siblings already collapsed — one entry per company, the Watchlist's own rule for
 * which Sibling stands for a company whose Keep was recorded against one that is now Archived.
 */
export type RelevanceKeptCompany = {
  readonly name: string;
  readonly nameKey: string;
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
 * having been listed there. The same five hosts docs/adr/0030 and docs/adr/0033 name as the
 * Sources this product reads Events from.
 */
const PLATFORM_EVENT_HOSTS: ReadonlySet<string> = new Set([
  "luma.com",
  "eventbrite.com",
  "meetup.com",
  "builder.aws.com",
  "techmeme.com",
]);

/**
 * Common English or tech words short enough to be a company's whole name and nothing else: a
 * title that happens to use one of these words is not a statement that the company is
 * attending. `nameKeyOfText`-folded, so the comparison reads a Kept company's name the same way
 * `titleNames` does.
 */
const COMMON_NAME_STOPLIST: ReadonlySet<string> = new Set(
  ["Scale", "Ramp", "Mercury", "Open", "Notion"].map(nameKeyOfText),
);

/** The shortest a Kept company's name may be and still be read out of a title. Below this, a
 * name is too short to be anything but a coincidence. */
const MIN_MATCHABLE_NAME_LENGTH = 5;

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

/** Whether `companyName`'s full name appears in `title`, by the Possible tier's title rule. */
function titleNames(title: string, companyName: string): boolean {
  const phrase = wordsOf(companyName);
  return phrase.length > 0 && containsPhrase(wordsOf(title), phrase);
}

/**
 * The host `url` names, for the Possible tier's link rule — or null where it is not a host this
 * rule may ever match: `url` names no host at all, or it names one of `PLATFORM_EVENT_HOSTS`,
 * which is the Event's own page and never a statement about who is attending.
 */
function matchableHostOf(url: string): string | null {
  const host = normaliseWebsiteHost(url);
  return host === null || PLATFORM_EVENT_HOSTS.has(host) ? null : host;
}

/**
 * The Possible-tier match for one Kept company against one Event, or null where neither of the
 * tier's two rules holds.
 *
 * The host rule is checked first and is never gated by the title rule's length or stoplist
 * checks — a website host is never read out of a title, so a short or common company name is no
 * weaker evidence there than a long, distinctive one. The stoplist's own effect is exactly to
 * make a common name's *title* evidence conditional on the host also agreeing, so once the host
 * has already matched, the company counts regardless of what list its name is on.
 */
function possibleMatch(
  event: RelevanceEvent,
  company: RelevanceKeptCompany,
): RelevanceMatch | null {
  if (
    company.websiteHost !== null &&
    company.websiteHost === matchableHostOf(event.url)
  ) {
    return { company: company.name, evidence: "link" };
  }

  if (
    company.name.trim().length < MIN_MATCHABLE_NAME_LENGTH ||
    COMMON_NAME_STOPLIST.has(nameKeyOfText(company.name))
  ) {
    return null;
  }

  return titleNames(event.name, company.name)
    ? { company: company.name, evidence: "title" }
    : null;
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
    .map((attendee) => ({
      company: attendee.name,
      evidence: "sector" as const,
      sector: attendee.sector,
    }));

  if (loose.length > 0) {
    return { tier: "loose", matched: loose };
  }

  return { tier: "none", matched: [] };
}
