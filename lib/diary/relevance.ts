import type { Sector } from "../../db/profile-input";

/**
 * How relevant an Event is to one reader's Watchlist, read fresh on every request and stored
 * nowhere — Ticket #446. Three tiers, strongest to weakest, and `none` where none applies:
 *
 * 1. **Confirmed**: a Kept company has a stored Attendance at the Event. A Source stated it.
 * 2. **Possible**: no Attendance, but the Event's own title or link names a Kept company. A
 *    hint, never an Attendance — nothing here writes one, and nothing here is inferred from a
 *    title into `event_attendances`. CONTEXT.md still says an Attendance is a Source's own
 *    statement.
 * 3. **Loosely linked**: no Kept company is named, but some company attending the Event — Kept
 *    or not — shares a Sector the reader cares about.
 *
 * `classifyEventRelevance` is the whole of it, as a pure function over data already read: no
 * fetch, no write, and the same inputs always give the same answer. `db/events.ts` is what
 * spends the answer, the way `lib/ingest/event-identity.ts` is spent by the same file for a
 * different question.
 */

export type RelevanceTier = "confirmed" | "possible" | "loose" | "none";

export type RelevanceEvidence = "attendance" | "title" | "link" | "sector";

export type RelevanceMatch = {
  readonly company: string;
  readonly evidence: RelevanceEvidence;
  /** Set only for `evidence: "sector"`: the Sector the match was made on, for the card's own
   * "Same Sector: <label>" reason, which needs the Sector and not only the fact of a match. */
  readonly sector?: Sector;
};

export type EventRelevance = {
  readonly tier: RelevanceTier;
  readonly matched: readonly RelevanceMatch[];
};

/**
 * A reader's Kept company as the Possible and Loosely-linked rules need it: Siblings already
 * collapsed to the one name and Sector the Watchlist would show, and every website host any
 * un-Archived Sibling states, since a Source's own-site link can live on any one of them.
 */
export type KeptCompanyForRelevance = {
  readonly name: string;
  readonly websiteHosts: readonly string[];
  readonly sector: Sector;
};

/** A company with a stored Attendance at the Event, Kept or not, Archived excluded — what the
 * Loosely-linked rule reads. */
export type AttendingCompanyForRelevance = {
  readonly name: string;
  readonly sector: Sector;
};

/** An Event (Listings already collapsed, per docs/adr/0033) as the relevance rules read it. */
export type EventForRelevance = {
  readonly name: string;
  readonly url: string;
  /**
   * The Kept companies with a stored Attendance at this Event — today's `important` and
   * `keptCompanies`, computed in SQL by `keptAttendees` in `db/events.ts` rather than again
   * here, so there is one answer to "did a Source state this" and not two.
   */
  readonly keptAttendees: readonly string[];
  readonly attendees: readonly AttendingCompanyForRelevance[];
};

/**
 * The Sectors a reader cares about: their Kept companies' Sectors, plus the Sectors their User
 * Profile states, minus whichever they have excluded. `other` is never excluded from this set
 * on purpose — `classifyEventRelevance` is what refuses to call it a link, so there is one place
 * that rule lives rather than two chances to disagree.
 */
export function sectorsOfInterest(
  keptCompanies: readonly KeptCompanyForRelevance[],
  userProfile: {
    readonly sectors: readonly Sector[];
    readonly excludedSectors: readonly Sector[];
  },
): ReadonlySet<Sector> {
  const excluded = new Set<Sector>(userProfile.excludedSectors);
  const sectors = new Set<Sector>();

  for (const company of keptCompanies) {
    if (!excluded.has(company.sector)) {
      sectors.add(company.sector);
    }
  }

  for (const sector of userProfile.sectors) {
    if (!excluded.has(sector)) {
      sectors.add(sector);
    }
  }

  return sectors;
}

/**
 * A short stoplist of company names that are also common English or tech words, so a title
 * mentioning the word is not read as naming the company. Not exhaustive — a new namesake found
 * in production is a new entry here, the same way `NON_COMPANY_HOSTS` in
 * `lib/ingest/company-identity.ts` grows.
 */
export const COMMON_WORD_COMPANY_NAMES: ReadonlySet<string> = new Set([
  "scale",
  "ramp",
  "mercury",
  "open",
  "notion",
  "base",
  "flow",
  "link",
  "bridge",
  "cover",
  "shield",
  "drive",
  "stack",
  "cloud",
  "forge",
  "spark",
  "pulse",
  "wave",
  "loop",
  "sync",
  "boost",
  "focus",
  "path",
  "anchor",
  "shift",
  "clear",
  "prime",
]);

/** A name is too short to trust as a title match on its own: "YC" or "Vite" is in too many
 * titles for the wrong reason to be worth the risk. */
const MIN_POSSIBLE_NAME_LENGTH = 5;

/**
 * The Event URLs' hosts that are never a host match for the Possible rule, as ADR 0028 and ADR
 * 0033 both read a platform host as no identity at all: the page a reader registers through
 * states nothing about which company is attending, and treating it as a match would make every
 * Luma-hosted Event a Possible match for whichever Kept company happens to use Luma too.
 */
export const RELEVANCE_PLATFORM_HOSTS: readonly string[] = [
  "luma.com",
  "eventbrite.com",
  "meetup.com",
  "builder.aws.com",
  "techmeme.com",
];

function isPlatformHost(host: string): boolean {
  return RELEVANCE_PLATFORM_HOSTS.some(
    (platform) => host === platform || host.endsWith(`.${platform}`),
  );
}

/** An Event's `url` reduced to the host the Possible rule compares, or null where `url` is not
 * an `http`/`https` URL — a shape `eventInputSchema` never actually allows, kept here anyway
 * because scraped data is hostile per CLAUDE.md and this is a boundary of its own. */
function eventUrlHost(url: string): string | null {
  let parsed: URL;

  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const host = parsed.host.toLowerCase().replace(/^www\./, "");
  return host.length === 0 ? null : host;
}

/** Text as the Possible rule's phrase match compares it: case-folded, punctuation dropped,
 * whitespace collapsed to single spaces — `normalisedEventTitle` in
 * `lib/ingest/event-identity.ts`'s own rule, repeated rather than imported so this file depends
 * on nothing outside `lib/diary`. */
function normalisedPhrase(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokensOf(text: string): string[] {
  const normalised = normalisedPhrase(text);
  return normalised.length === 0 ? [] : normalised.split(" ");
}

/**
 * Whether `phrase` appears in `haystack` as a contiguous run of whole words, never as part of a
 * longer one. Checking a run of tokens rather than a substring is what keeps a multi-word name
 * from matching on one of its words alone: "Acme Robotics Labs" is a three-token phrase, and
 * "Acme Robotics Demo Night" contains the two-token phrase "Acme Robotics" but not that one.
 */
function containsPhrase(haystack: string, phrase: string): boolean {
  const haystackTokens = tokensOf(haystack);
  const phraseTokens = tokensOf(phrase);

  if (phraseTokens.length === 0) {
    return false;
  }

  for (
    let start = 0;
    start + phraseTokens.length <= haystackTokens.length;
    start += 1
  ) {
    if (
      phraseTokens.every(
        (token, offset) => haystackTokens[start + offset] === token,
      )
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Every Possible match one Kept company earns against the Event, title and link judged
 * separately: a company can match on both, on one, or on neither. Named Possible rather than a
 * single boolean so that `matched` can carry the strongest story, and so a stoplisted name's
 * title gets reported only when the host also agrees — the one case where the stoplist refuses
 * the title on its own.
 */
function possibleMatchesFor(
  event: Pick<EventForRelevance, "name" | "url">,
  company: KeptCompanyForRelevance,
): RelevanceMatch[] {
  const matches: RelevanceMatch[] = [];

  const eventHost = eventUrlHost(event.url);
  const hostMatches =
    eventHost !== null &&
    !isPlatformHost(eventHost) &&
    company.websiteHosts.includes(eventHost);

  if (hostMatches) {
    matches.push({ company: company.name, evidence: "link" });
  }

  const stoplisted = COMMON_WORD_COMPANY_NAMES.has(
    normalisedPhrase(company.name),
  );

  // A stoplisted name is a false-positive risk on the title alone — "Scale" inside "Scale your
  // team with AI" names nobody — so it only counts once the host evidence already holds, and a
  // name too short to trust ("YC", a four-letter word) never counts on the title at all.
  const titleEligible =
    company.name.trim().length >= MIN_POSSIBLE_NAME_LENGTH &&
    (!stoplisted || hostMatches);

  if (titleEligible && containsPhrase(event.name, company.name)) {
    matches.push({ company: company.name, evidence: "title" });
  }

  return matches;
}

/**
 * Classifies one Event's relevance to a reader's Watchlist. Pure: it reads nothing, writes
 * nothing, and the same three arguments always give the same answer, which is what lets
 * `db/events.ts` compute this per reader on every request rather than storing it.
 *
 * Precedence is strict and stops at the first tier that applies: Confirmed first, because an
 * Attendance is a Source's own statement and outranks a guess; Possible next, because naming a
 * Kept company — even as a hint — outranks naming nobody the reader has judged; Loosely linked
 * last, and only once neither of the stronger two holds.
 */
export function classifyEventRelevance(
  event: EventForRelevance,
  keptCompanies: readonly KeptCompanyForRelevance[],
  sectors: ReadonlySet<Sector>,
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

  const possible = keptCompanies.flatMap((company) =>
    possibleMatchesFor(event, company),
  );

  if (possible.length > 0) {
    return { tier: "possible", matched: possible };
  }

  // Sector `other` is the honest "nothing else fits" answer per CONTEXT.md, not a preference
  // anyone can share an Event over, so it never counts as a link even when it is literally in
  // `sectors` — a reader who Kept only `other` companies and stated no Sector has stated no
  // Sector worth matching, not a preference for "other".
  const loose = event.attendees.find(
    (attendee) => attendee.sector !== "other" && sectors.has(attendee.sector),
  );

  if (loose !== undefined) {
    return {
      tier: "loose",
      matched: [{ company: loose.name, evidence: "sector", sector: loose.sector }],
    };
  }

  return { tier: "none", matched: [] };
}
