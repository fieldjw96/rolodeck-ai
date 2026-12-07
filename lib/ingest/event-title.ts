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
