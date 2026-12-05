import { describe, expect, it } from "vitest";

import type { Sector } from "../../db/profile-input";
import {
  classifyEventRelevance,
  type RelevanceEvent,
  type RelevanceKeptCompany,
  type RelevanceUserProfile,
} from "./relevance";

const NO_USER_PROFILE: RelevanceUserProfile = {
  sectors: [],
  excludedSectors: [],
};

/** No Attendance, no Kept companies, no attendees: `none` by default. */
const BLANK_EVENT: RelevanceEvent = {
  name: "Some Meetup",
  url: "https://example.com/some-meetup",
  keptAttendees: [],
  attendees: [],
};

function keptCompany(
  overrides: Partial<RelevanceKeptCompany> = {},
): RelevanceKeptCompany {
  return {
    name: "Acme Robotics",
    nameKey: "acme robotics",
    websiteHost: null,
    sector: "hardware-robotics",
    ...overrides,
  };
}

describe("classifyEventRelevance: confirmed", () => {
  it("is confirmed when a Kept company has a stored Attendance", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      keptAttendees: ["Acme Robotics"],
    };

    expect(classifyEventRelevance(event, [], NO_USER_PROFILE)).toEqual({
      tier: "confirmed",
      matched: [{ company: "Acme Robotics", evidence: "attendance" }],
    });
  });

  it("names every Kept attendee, in the order they were given", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      keptAttendees: ["Quiet Co", "Sprocket"],
    };

    expect(classifyEventRelevance(event, [], NO_USER_PROFILE).matched).toEqual([
      { company: "Quiet Co", evidence: "attendance" },
      { company: "Sprocket", evidence: "attendance" },
    ]);
  });
});

describe("classifyEventRelevance: possible", () => {
  it("matches a Kept company's full name in the Event title", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Acme Robotics Demo Night",
    };

    expect(
      classifyEventRelevance(event, [keptCompany()], NO_USER_PROFILE),
    ).toEqual({
      tier: "possible",
      matched: [{ company: "Acme Robotics", evidence: "title" }],
    });
  });

  it("does not match when the Kept name is longer than the title's phrase", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Acme Robotics Demo Night",
    };
    const company = keptCompany({
      name: "Acme Robotics Labs",
      nameKey: "acme robotics labs",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });

  it("does not match on one token of a multi-word name", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Acme Robotics Demo Night",
    };
    // "Acme" alone is also under the five-character floor, which is the actual reason this
    // one token never matches; see the stoplist-independent length test below for the case
    // where length alone would not have been enough.
    const company = keptCompany({ name: "Acme", nameKey: "acme" });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });

  it("never matches a name shorter than five characters, even as a whole word", () => {
    const event: RelevanceEvent = { ...BLANK_EVENT, name: "Acme Demo Night" };
    const company = keptCompany({ name: "Acme", nameKey: "acme" });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });

  it("does not match a stoplisted common name by title alone", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Scale your team with AI",
    };
    const company = keptCompany({ name: "Scale", nameKey: "scale" });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });

  it("matches a stoplisted common name once its website host also agrees", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Scale your team with AI",
      url: "https://scale.com/blog/ai",
    };
    const company = keptCompany({
      name: "Scale",
      nameKey: "scale",
      websiteHost: "scale.com",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [{ company: "Scale", evidence: "link" }],
    });
  });

  it("matches a Kept company's own-site URL", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "AI Founders Mixer",
      url: "https://acme-robotics.com/events/mixer",
    };
    const company = keptCompany({ websiteHost: "acme-robotics.com" });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [{ company: "Acme Robotics", evidence: "link" }],
    });
  });

  it("never matches a luma.com URL by host", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "AI Founders Mixer",
      url: "https://luma.com/abc123",
    };
    // A Kept company that, implausibly, states luma.com as its own website: the platform-host
    // rule still refuses the match, which is the point of the rule rather than a corner of it.
    const company = keptCompany({ websiteHost: "luma.com" });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });

  it("never matches eventbrite.com, meetup.com, builder.aws.com or techmeme.com by host", () => {
    const platformHosts = [
      "https://eventbrite.com/e/123",
      "https://meetup.com/foo/events/1",
      "https://builder.aws.com/connect/event/1",
      "https://techmeme.com/",
    ];

    for (const url of platformHosts) {
      const event: RelevanceEvent = { ...BLANK_EVENT, url };
      const company = keptCompany({
        websiteHost: new URL(url).hostname.replace(/^www\./, ""),
      });

      expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual(
        { tier: "none", matched: [] },
      );
    }
  });
});

describe("classifyEventRelevance: loose", () => {
  const FINTECH_KEEP: RelevanceKeptCompany = keptCompany({
    name: "Mondly",
    nameKey: "mondly",
    sector: "fintech",
  });

  it("is loose when an unKept attending company shares a Kept Sector", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      attendees: [{ name: "Unkept Fintech Co", sector: "fintech" }],
    };

    expect(
      classifyEventRelevance(event, [FINTECH_KEEP], NO_USER_PROFILE),
    ).toEqual({
      tier: "loose",
      matched: [
        { company: "Unkept Fintech Co", evidence: "sector", sector: "fintech" },
      ],
    });
  });

  it("is none when the attending company is in a Sector the reader has not Kept", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      attendees: [{ name: "Unkept Biotech Co", sector: "health-bio" }],
    };

    expect(
      classifyEventRelevance(event, [FINTECH_KEEP], NO_USER_PROFILE),
    ).toEqual({ tier: "none", matched: [] });
  });

  it("is none when the Event has no Attendance at all", () => {
    expect(
      classifyEventRelevance(BLANK_EVENT, [FINTECH_KEEP], NO_USER_PROFILE),
    ).toEqual({ tier: "none", matched: [] });
  });

  it("counts a Sector the reader stated on their User Profile, with no Kept company in it", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      attendees: [{ name: "Climate Co", sector: "climate-energy" }],
    };
    const userProfile: RelevanceUserProfile = {
      sectors: ["climate-energy"],
      excludedSectors: [],
    };

    expect(classifyEventRelevance(event, [], userProfile)).toEqual({
      tier: "loose",
      matched: [
        { company: "Climate Co", evidence: "sector", sector: "climate-energy" },
      ],
    });
  });

  it("never counts Sector 'other'", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      attendees: [{ name: "Other Co", sector: "other" }],
    };
    const keptOther = keptCompany({ sector: "other" });

    expect(classifyEventRelevance(event, [keptOther], NO_USER_PROFILE)).toEqual(
      { tier: "none", matched: [] },
    );
  });

  it("drops a Sector the reader excluded, even though a Kept company is in it", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      attendees: [{ name: "Unkept Fintech Co", sector: "fintech" }],
    };
    const userProfile: RelevanceUserProfile = {
      sectors: [],
      excludedSectors: ["fintech"],
    };

    expect(classifyEventRelevance(event, [FINTECH_KEEP], userProfile)).toEqual({
      tier: "none",
      matched: [],
    });
  });
});

describe("classifyEventRelevance: precedence", () => {
  const sectorSharingAttendee = {
    name: "Loosely Related Co",
    sector: "fintech" as Sector,
  };

  const event: RelevanceEvent = {
    name: "Acme Robotics Demo Night",
    url: "https://example.com/demo-night",
    keptAttendees: [],
    attendees: [sectorSharingAttendee],
  };

  const titleMatchable = keptCompany({ sector: "fintech" });

  it("prefers confirmed over possible, loose and none", () => {
    const confirmedEvent: RelevanceEvent = {
      ...event,
      keptAttendees: ["Acme Robotics"],
    };

    expect(
      classifyEventRelevance(confirmedEvent, [titleMatchable], NO_USER_PROFILE),
    ).toEqual({
      tier: "confirmed",
      matched: [{ company: "Acme Robotics", evidence: "attendance" }],
    });
  });

  it("prefers possible over loose and none", () => {
    expect(
      classifyEventRelevance(event, [titleMatchable], NO_USER_PROFILE),
    ).toEqual({
      tier: "possible",
      matched: [{ company: "Acme Robotics", evidence: "title" }],
    });
  });

  it("prefers loose over none once possible does not hold", () => {
    const noTitleMatch: RelevanceKeptCompany = keptCompany({
      name: "Zephyr Systems",
      nameKey: "zephyr systems",
      sector: "fintech",
    });

    expect(
      classifyEventRelevance(event, [noTitleMatch], NO_USER_PROFILE),
    ).toEqual({
      tier: "loose",
      matched: [
        {
          company: "Loosely Related Co",
          evidence: "sector",
          sector: "fintech",
        },
      ],
    });
  });

  it("is none when nothing applies", () => {
    expect(classifyEventRelevance(BLANK_EVENT, [], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });
});
