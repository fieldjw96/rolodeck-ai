// @vitest-environment node
import { describe, expect, it } from "vitest";

import { parseEventInput } from "./event-input";

/**
 * The Events boundary, from the outside: what a Source may state and what it may not. The
 * counterpart to `db/profile-input.test.ts`. Per CLAUDE.md, a Source that changes shape must
 * fail here naming the field, so every rejection below is checked by name rather than merely
 * counted.
 */

const MEETUP = {
  externalId: "meetup@example.com",
  name: "Robotics Meetup",
  startDate: "2026-09-20",
  url: "https://example.com/meetup",
  attendees: [],
};

/** The field a candidate was rejected on, or null where it was accepted. */
function rejectedField(raw: unknown): string | null {
  const result = parseEventInput(raw);
  return result.success ? null : result.rejection.field;
}

describe("an Event's startTime", () => {
  it("accepts a 24-hour clock time at either end of the day", () => {
    for (const startTime of ["00:00", "09:05", "23:59"]) {
      const result = parseEventInput({ ...MEETUP, startTime });

      expect(result.success, `${startTime} must be accepted`).toBe(true);
      if (result.success) {
        expect(result.data.startTime).toBe(startTime);
      }
    }
  });

  it("rejects an hour that is not an hour, naming the field", () => {
    // 24:00 is a real ISO 8601 spelling of midnight and is still not a clock time anyone reads
    // off a page, so it is refused rather than folded to 00:00.
    expect(rejectedField({ ...MEETUP, startTime: "24:00" })).toBe("startTime");
  });

  it("rejects a time that is not zero-padded, or carries seconds, or is not 24-hour", () => {
    expect(rejectedField({ ...MEETUP, startTime: "9:00" })).toBe("startTime");
    expect(rejectedField({ ...MEETUP, startTime: "18:00:00" })).toBe(
      "startTime",
    );
    expect(rejectedField({ ...MEETUP, startTime: "6pm" })).toBe("startTime");
  });

  it("is optional: a Source that states only a date states no time", () => {
    const result = parseEventInput(MEETUP);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.startTime).toBeUndefined();
    }
  });
});
