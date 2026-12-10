import { describe, expect, it } from "vitest";

import { cleanEventTitle, stripTrailingDateTime } from "./event-title";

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

describe("cleaning a Luma `Venue Placeholder` prefix and a doubled `Members Only` suffix", () => {
  it("cleans all six Frontier Tower titles to the clean name plus one Members Only", () => {
    const cases: readonly [string, string][] = [
      [
        "Venue Placeholder – Spaceship (Jan 9) – Lifespan.io Longevity Biotech Pitch Day - Members Only - Members Only",
        "Lifespan.io Longevity Biotech Pitch Day - Members Only",
      ],
      [
        "Venue Placeholder – Spaceship (Jan 12) – Infinita Federalism 2.0 - Members Only - Members Only",
        "Infinita Federalism 2.0 - Members Only",
      ],
      [
        "Venue Placeholder – Spaceship (Jan 13) – Austral Group IEBSMA Visit - Members Only - Members Only",
        "Austral Group IEBSMA Visit - Members Only",
      ],
      [
        "Venue Placeholder – Spaceship (Jan 13) – Gero Longevity Event (JPM week) - Members Only - Members Only",
        "Gero Longevity Event (JPM week) - Members Only",
      ],
      [
        "Venue Placeholder – Spaceship (Feb 4) – CfBI Microfluidics Consortium Open Day - Members Only - Members Only",
        "CfBI Microfluidics Consortium Open Day - Members Only",
      ],
      [
        "Venue Placeholder – Spaceship (Feb 28) – AltruAgent AI Agent Gaming Tournament - Members Only - Members Only",
        "AltruAgent AI Agent Gaming Tournament - Members Only",
      ],
      [
        "Venue Placeholder – Spaceship (Jul 29) – UC Berkeley Class Tour - Members Only - Members Only",
        "UC Berkeley Class Tour - Members Only",
      ],
    ];

    for (const [raw, clean] of cases) {
      expect(cleanEventTitle(raw)).toBe(clean);
    }
  });

  it("leaves a single trailing Members Only unchanged", () => {
    expect(cleanEventTitle("Founders Mixer - Members Only")).toBe(
      "Founders Mixer - Members Only",
    );
  });

  it("collapses a doubled suffix introduced by a pipe or an en dash, case-insensitively", () => {
    expect(cleanEventTitle("Founders Mixer | members only | MEMBERS ONLY")).toBe(
      "Founders Mixer - Members Only",
    );
    expect(
      cleanEventTitle("Founders Mixer – Members Only – Members Only"),
    ).toBe("Founders Mixer - Members Only");
  });

  it("leaves other placeholder wording out of scope alone", () => {
    expect(
      cleanEventTitle(
        "PLACEHOLDER - Cafe 2035 - San Francisco Launch - Members Only",
      ),
    ).toBe("PLACEHOLDER - Cafe 2035 - San Francisco Launch - Members Only");
    expect(cleanEventTitle("TBA - Placeholder - Open Registration")).toBe(
      "TBA - Placeholder - Open Registration",
    );
  });

  it("leaves a title with Venue Placeholder in the middle alone", () => {
    const middle =
      "Panel: Venue Placeholder – Spaceship (Jan 9) – Something Else";
    expect(cleanEventTitle(middle)).toBe(middle);
  });

  it("leaves the original name where a prefix has nothing stated after it", () => {
    const prefixOnly = "Venue Placeholder – Spaceship (Jan 9) – ";
    expect(cleanEventTitle(prefixOnly)).toBe(prefixOnly);
  });

  it("is idempotent", () => {
    const raw =
      "Venue Placeholder – Spaceship (Jan 9) – Lifespan.io Longevity Biotech Pitch Day - Members Only - Members Only";
    const cleaned = cleanEventTitle(raw);
    expect(cleanEventTitle(cleaned)).toBe(cleaned);
  });
});
