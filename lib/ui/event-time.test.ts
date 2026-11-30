import { describe, expect, it } from "vitest";

import { formatEventTime } from "./event-time";

describe("formatEventTime", () => {
  it("writes a 24-hour clock time as en-US 12-hour time", () => {
    expect(formatEventTime("18:00")).toBe("6:00 PM");
    expect(formatEventTime("09:30")).toBe("9:30 AM");
  });

  it("writes both noon and midnight as 12, on the right side of the day", () => {
    expect(formatEventTime("00:00")).toBe("12:00 AM");
    expect(formatEventTime("12:00")).toBe("12:00 PM");
  });

  it("does not depend on the viewer's own time zone", () => {
    // An Event's start time is a clock on a wall in the Event's own city, not an instant, so
    // the answer is the same for a reader in Auckland as for one in Honolulu — exactly as the
    // Diary's date formatters already behave. Asserted by formatting the boundary values a
    // non-UTC zone would move across a day: a reader east of Greenwich would see "1:00 AM"
    // tomorrow for the first, and one west of it "11:00 PM" yesterday for the second.
    expect(formatEventTime("00:00")).toBe("12:00 AM");
    expect(formatEventTime("23:59")).toBe("11:59 PM");
  });

  it("separates the minutes from AM or PM with a plain space, whatever ICU is installed", () => {
    // ICU has moved this separator between a space and U+202F across CLDR releases. The Diary
    // should read the same here, in CI and on Vercel, so the formatter folds it.
    expect(formatEventTime("18:00")).not.toMatch(/[  ]/);
  });
});
