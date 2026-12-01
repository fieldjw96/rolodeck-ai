/**
 * The one way an Open role's `postedAt` is written as "Posted <relative date>" on the Roles
 * tab, so a second copy of this formatter never drifts from it.
 */

const RELATIVE = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_PER_MONTH = 30;
const MONTHS_PER_YEAR = 12;

/**
 * An ISO instant as "today", "yesterday", "N days ago", and on up through months and years,
 * whichever `Intl.RelativeTimeFormat` reads most naturally for the gap. `now` is injectable so
 * a test does not depend on when it runs.
 */
export function formatRelativeDate(
  iso: string,
  now: Date = new Date(),
): string {
  const days = Math.round((now.getTime() - new Date(iso).getTime()) / DAY_MS);

  if (days < DAYS_PER_MONTH) {
    return RELATIVE.format(-days, "day");
  }

  const months = Math.round(days / DAYS_PER_MONTH);

  if (months < MONTHS_PER_YEAR) {
    return RELATIVE.format(-months, "month");
  }

  return RELATIVE.format(-Math.round(months / MONTHS_PER_YEAR), "year");
}
