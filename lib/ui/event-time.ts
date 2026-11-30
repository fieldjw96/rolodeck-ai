/**
 * The one way an Event's start time is written, shared by the Diary and the Watchlist card's
 * Events tab so the two never drift the way two copies of a formatter would.
 */

/**
 * An Event's start time is a clock time in the Event's own local time, not an instant, so it is
 * formatted in UTC — exactly as the Diary and the card format `start_date`. Formatting it in the
 * viewer's own zone would turn a 6pm San Francisco mixer into 9pm for a reader in New York, and
 * the Event's date, sitting beside it, has never moved for that reader either.
 */
const EVENT_TIME = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  hour: "numeric",
  minute: "2-digit",
});

/**
 * `HH:MM` on a 24-hour clock — the shape `eventInputSchema.startTime` accepts and `db/events.ts`
 * hands out — as en-US 12-hour time: `"18:00"` reads "6:00 PM", `"00:00"` reads "12:00 AM".
 */
export function formatEventTime(time: string): string {
  // ICU has moved the separator before "AM"/"PM" between a plain space and a narrow no-break
  // space across CLDR releases, so the same call answers differently on two Node versions —
  // here, in CI and on Vercel. The pattern an en-US short time follows holds exactly one run of
  // whitespace, so folding every run to a plain space leaves the Diary reading the same
  // everywhere, and lets a test assert the string it shows. Written as `\s` rather than as the
  // code points themselves: an invisible character in a character class is a character class
  // nobody can review.
  return EVENT_TIME.format(new Date(`1970-01-01T${time}:00Z`)).replace(
    /\s+/g,
    " ",
  );
}
