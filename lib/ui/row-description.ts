/**
 * How many characters of `profiles.description` a row shows before it is cut off with an
 * ellipsis and given a control to expand it. A character budget rather than a measured overflow:
 * a description's own length is the same on every viewport and in every test, where
 * `scrollHeight > clientHeight` is a number jsdom has no layout to produce, and "a row with a
 * short description is shown in full and has nothing to expand" has to be decided one way or the
 * other before the row renders. Shared by Search's full-width rows and the Watchlist's compact
 * card, so the two never cut a description two different ways.
 */
export const ROW_DESCRIPTION_LIMIT = 180;

/**
 * The head of a description too long for one row, ellipsis included, or null where the whole of
 * it fits and there is nothing to expand. Cut at the last word boundary inside the budget, so a
 * row never ends mid-word, unless the budget holds no space at all.
 */
export function truncatedDescription(description: string): string | null {
  const whole = description.trim();

  if (whole.length <= ROW_DESCRIPTION_LIMIT) {
    return null;
  }

  const head = whole.slice(0, ROW_DESCRIPTION_LIMIT);
  const lastSpace = head.lastIndexOf(" ");

  return `${(lastSpace > 0 ? head.slice(0, lastSpace) : head).trimEnd()}…`;
}
