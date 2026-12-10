/**
 * An Event's `name`, stripped of a trailing date or time a parser leaked into it. Ticket #482:
 * a Listing read as "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec
 * 7, 2026, 7:00 PM" when the date and the time belong in `startDate`/`startTime`, which
 * `lib/ingest/event-identity.ts` already holds apart from the title.
 *
 * Only a trailing block is ever touched: a date at the start or in the middle of a title is part
 * of what the title says, the same restriction `reducedEventTitle` in `event-identity.ts` places
 * on the trailing place and gathering words it drops. And the block has to actually state a
 * weekday, a year or a clock time to count — a bare month and day is too weak a signal to tell a
 * leaked date apart from a title that is genuinely about one, such as "Hack Night, Dec 7".
 */

const WEEKDAY =
  "(?:Mon(?:day)?|Tue(?:s(?:day)?)?|Wed(?:nesday)?|Thu(?:r(?:s(?:day)?)?)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)";

const MONTH =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";

/** A comma, a dash, an en dash or a pipe — what the acceptance criteria call the introducer. */
const SEPARATOR = "(?:,|-|\\u2013|\\|)";

/**
 * One trailing date/time block: a separator, then an optional weekday, a month, a day, and then
 * an optional year and/or an optional clock time. Capture groups, in order: weekday, month, day,
 * year, time, AM/PM, time zone. `stripTrailingDateTime` reads groups 1 (weekday), 4 (year) and 5
 * (time) to decide whether the block is stated strongly enough to strip.
 */
const TRAILING_DATE_TIME = new RegExp(
  `\\s*${SEPARATOR}\\s*` +
    `(?:(${WEEKDAY})\\.?\\s*,?\\s*)?` +
    `(${MONTH})\\.?\\s+` +
    `(\\d{1,2})(?:st|nd|rd|th)?` +
    `(?:\\s*,?\\s*(\\d{4}))?` +
    `(?:\\s*,?\\s*(\\d{1,2}:\\d{2})\\s*(AM|PM|am|pm)?\\s*(PT|PST|PDT)?)?` +
    `\\s*$`,
  "i",
);

/**
 * `name` with one trailing date/time block removed, or `name` unchanged where there is none, the
 * block states only a month and a day, or stripping it would leave fewer than three characters —
 * never a real title, and more likely a sign the whole string was mistaken for a date than that
 * three characters of a real one survived.
 *
 * `name` is not part of `persistEvents`' write key (`(source, external_id)`), so this needs no
 * migration and no backfill: a row written with a leaked date heals the next time its Source is
 * ingested.
 */
export function stripTrailingDateTime(name: string): string {
  const match = TRAILING_DATE_TIME.exec(name);

  if (match === null) {
    return name;
  }

  const [, weekday, , , year, time] = match;

  if (weekday === undefined && year === undefined && time === undefined) {
    return name;
  }

  const kept = name.slice(0, match.index);

  return kept.trim().length < 3 ? name : kept;
}

/**
 * A `Venue Placeholder` prefix the Luma calendar `luma-frontier-tower-sf` states on its own
 * page: `Venue Placeholder`, a spaced dash (hyphen, en dash or em dash), a venue name of 1-60
 * characters with no dash in it, a parenthesised month and day such as `(Jan 9)`, and another
 * spaced dash. Ticket #494: "Venue Placeholder – Spaceship (Jan 9) – Lifespan.io Longevity
 * Biotech Pitch Day" is the Source's own wording for the Event actually called "Lifespan.io
 * Longevity Biotech Pitch Day".
 *
 * Anchored to the very start (`^`) — a title that merely mentions "Venue Placeholder" partway
 * through is making a claim of its own, not stating this prefix, so it is left alone.
 */
const VENUE_PLACEHOLDER_PREFIX = new RegExp(
  `^Venue Placeholder\\s*[-\\u2013\\u2014]\\s*` +
    `[^-\\u2013\\u2014]{1,60}?` +
    `\\s*\\(${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\)` +
    `\\s*[-\\u2013\\u2014]\\s*`,
  "i",
);

/**
 * Two or more consecutive trailing ` - Members Only` segments, introduced by a hyphen, an en
 * dash or a pipe and case-insensitive — the same Source's doubled suffix, "… Pitch Day -
 * Members Only - Members Only". A single trailing "Members Only" is a real statement ("this
 * Event is members-only") and is left exactly as stated.
 */
const DOUBLED_MEMBERS_ONLY_SUFFIX = new RegExp(
  `(?:\\s*[-\\u2013|]\\s*Members\\s+Only){2,}\\s*$`,
  "i",
);

/**
 * `name` with a leading `Venue Placeholder – <venue> (<Mon D>) – ` prefix and a doubled
 * trailing ` - Members Only - Members Only` collapsed to one, both per Ticket #494. Either,
 * both, or neither may apply to a given title.
 *
 * Idempotent: a title this has already cleaned no longer starts with `Venue Placeholder` and no
 * longer carries two consecutive `Members Only` segments, so a second pass changes nothing —
 * which is what lets `sanitizeEventInput` and the backfill both call it freely, the same
 * guarantee `stripTrailingDateTime` above keeps.
 *
 * Never returns fewer than three characters: where cleaning would leave less than that — a
 * prefix with nothing stated after it, say — the original `name` is kept instead, the same
 * guard `stripTrailingDateTime` applies for the same reason.
 */
export function cleanEventTitle(name: string): string {
  const cleaned = name
    .replace(VENUE_PLACEHOLDER_PREFIX, "")
    .replace(DOUBLED_MEMBERS_ONLY_SUFFIX, " - Members Only")
    .trim();

  return cleaned.length < 3 ? name : cleaned;
}
