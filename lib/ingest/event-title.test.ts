import { describe, expect, it } from "vitest";

import { stripTrailingDateTime } from "./event-title";

const META_LEAK =
  "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM";
const META_TITLE =
  "A Priority Queue Became the Backbone of Meta's AI Infrastructure";

describe("stripping a trailing date/time a parser leaked into an Event's name", () => {
  it("strips the Meta title's leaked weekday, date and time", () => {
    expect(stripTrailingDateTime(META_LEAK)).toBe(META_TITLE);
  });

  it("strips a dash-introduced weekday, date and time with no year but a time zone", () => {
    expect(
      stripTrailingDateTime(
        "Frontier Tower Open House - Tue, Dec 8, 6:00 PM PST",
      ),
    ).toBe("Frontier Tower Open House");
  });

  it("strips a comma-introduced date with a year and no time", () => {
    expect(stripTrailingDateTime("AI Summit Kickoff, Dec 7, 2026")).toBe(
      "AI Summit Kickoff",
    );
  });

  it("strips an en dash and a pipe the same way as a comma or a dash", () => {
    expect(stripTrailingDateTime("Demo Day – Dec 7, 2026")).toBe("Demo Day");
    expect(stripTrailingDateTime("Demo Day | Mon, Dec 7")).toBe("Demo Day");
  });

  it("leaves a title with a date in the middle or at the start alone", () => {
    expect(stripTrailingDateTime("December 2026 Roundup")).toBe(
      "December 2026 Roundup",
    );
    expect(stripTrailingDateTime("Dec 7 Hackathon")).toBe("Dec 7 Hackathon");
  });

  it("leaves a bare trailing year with no month alone", () => {
    expect(stripTrailingDateTime("Web3 2026: The Year Ahead")).toBe(
      "Web3 2026: The Year Ahead",
    );
  });

  it("leaves a trailing month and day alone when nothing else marks it as a leak", () => {
    expect(stripTrailingDateTime("Hack Night, Dec 7")).toBe(
      "Hack Night, Dec 7",
    );
  });

  it("leaves a title that is nothing but a date alone", () => {
    expect(stripTrailingDateTime("Dec 7, 2026")).toBe("Dec 7, 2026");
  });

  it("leaves the name as it was where stripping would leave fewer than three characters", () => {
    expect(stripTrailingDateTime(", Dec 7, 2026, 7:00 PM")).toBe(
      ", Dec 7, 2026, 7:00 PM",
    );
  });
});
