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
    // Diary's date formatters already behave. Asserted on the two values a non-UTC zone would
    // move across a day: east of Greenwich the first would read "1:00 AM" or later, and west of
    // it the second would fall back to "11:59 AM" or earlier.
    expect(formatEventTime("00:00")).toBe("12:00 AM");
    expect(formatEventTime("23:59")).toBe("11:59 PM");
  });

  it("writes printable ASCII, whatever ICU is installed", () => {
    // ICU has moved the separator before "AM"/"PM" between a plain space and a narrow no-break
    // space across CLDR releases. The Diary should read the same here, in CI and on Vercel, so
    // the formatter folds it — and this fails on the invisible character rather than on a
    // string comparison nobody can tell apart from the one above.
    for (const time of ["00:00", "09:30", "12:00", "18:00", "23:59"]) {
      expect(formatEventTime(time)).toMatch(/^[\x20-\x7e]+$/);
    }
  });
});
