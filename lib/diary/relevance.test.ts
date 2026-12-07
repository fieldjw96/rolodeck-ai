import { describe, expect, it } from "vitest";

import type { Sector } from "../../db/profile-input";
import {
  classifyEventRelevance,
  distinctiveNameWordsOf,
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
  location: null,
  keptAttendees: [],
  attendees: [],
};

function keptCompany(
  overrides: Partial<RelevanceKeptCompany> = {},
): RelevanceKeptCompany {
  const name = overrides.name ?? "Acme Robotics";

  return {
    name,
    nameKey: "acme robotics",
    distinctiveNameWords: distinctiveNameWordsOf(name),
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
    // "International" is not one of `GENERIC_NAME_SUFFIXES`, so it stays part of the
    // distinctive name and the title's shorter phrase still does not contain it — unlike a
    // generic or legal suffix such as "Labs", which the distinctive-name rule strips.
    const company = keptCompany({
      name: "Acme Robotics International",
      nameKey: "acme robotics international",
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

  it("never matches a listing platform's own host by host, however many there are", () => {
    const platformHosts = [
      "https://eventbrite.com/e/123",
      "https://eventbrite.co.uk/e/123",
      "https://eventbrite.de/e/123",
      "https://meetup.com/foo/events/1",
      "https://builder.aws.com/connect/event/1",
      "https://techmeme.com/",
      "https://lu.ma/abc123",
      "https://partiful.com/e/abc123",
      "https://sessionize.com/some-demo-night",
      "https://splashthat.com/some-demo-night",
      "https://cvent.com/e/abc123",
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

  it("matches a subdomain of a Kept company's own website host", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "AI Founders Mixer",
      url: "https://events.acme-robotics.com/mixer",
    };
    const company = keptCompany({ websiteHost: "acme-robotics.com" });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [{ company: "Acme Robotics", evidence: "link" }],
    });
  });

  it("is possible when a Kept company's distinctive name is named at the Event's own venue", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "A Totally Unrelated Title",
      location: "Cognition HQ, 1 Market St, San Francisco, CA",
    };
    const company = keptCompany({
      name: "Cognition AI",
      nameKey: "cognition ai",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [{ company: "Cognition AI", evidence: "venue" }],
    });
  });

  it("is possible when a Kept company's distinctive name is the first luma.com slug segment", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "A Totally Unrelated Title",
      url: "https://luma.com/cognition-demo-day",
    };
    const company = keptCompany({
      name: "Cognition AI",
      nameKey: "cognition ai",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [{ company: "Cognition AI", evidence: "slug" }],
    });
  });

  it("is possible when a Kept company's distinctive name is the first lu.ma slug segment", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "A Totally Unrelated Title",
      url: "https://lu.ma/cognition-launch-party",
    };
    const company = keptCompany({
      name: "Cognition AI",
      nameKey: "cognition ai",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [{ company: "Cognition AI", evidence: "slug" }],
    });
  });

  it("never reads a Kept company's own-site path as a slug", () => {
    // The slug rule only ever reads a listing platform's own path; a company's own site is not
    // something a curator wrote, so its path is never matched this way.
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "A Totally Unrelated Title",
      url: "https://acme-robotics.com/cognition-demo-day",
    };
    const company = keptCompany({
      name: "Cognition AI",
      nameKey: "cognition ai",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });

  it("strips a leading 'The' and trailing generic or legal words to find the distinctive name", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Gearworks Demo Night",
    };
    const company = keptCompany({
      name: "The Gearworks Technologies, Inc.",
      nameKey: "the gearworks technologies, inc.",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [
        { company: "The Gearworks Technologies, Inc.", evidence: "title" },
      ],
    });
  });

  it("reduces 'Acme.ai', 'Acme-AI' and 'Acme AI' to the same distinctive name", () => {
    for (const name of ["Acme.ai", "Acme-AI", "Acme AI"]) {
      expect(distinctiveNameWordsOf(name)).toEqual(["acme"]);
    }
  });

  it("matches nothing when a company's name reduces to no distinctive words at all", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Technologies Night",
    };
    const company = keptCompany({
      name: "AI Technologies",
      nameKey: "ai technologies",
    });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });

  it("never matches a stoplisted common name by venue or slug either, once its host does not agree", () => {
    const stoplisted = [
      keptCompany({ name: "Scale", nameKey: "scale" }),
      keptCompany({ name: "Ramp", nameKey: "ramp" }),
      keptCompany({ name: "Mercury", nameKey: "mercury" }),
      keptCompany({ name: "Open", nameKey: "open" }),
      keptCompany({ name: "Notion", nameKey: "notion" }),
    ];

    for (const company of stoplisted) {
      const venueEvent: RelevanceEvent = {
        ...BLANK_EVENT,
        name: "An Unrelated Mixer",
        location: `${company.name} Office, San Francisco, CA`,
      };
      const slugEvent: RelevanceEvent = {
        ...BLANK_EVENT,
        name: "An Unrelated Mixer",
        url: `https://luma.com/${company.nameKey}-demo-day`,
      };

      expect(
        classifyEventRelevance(venueEvent, [company], NO_USER_PROFILE),
      ).toEqual({ tier: "none", matched: [] });
      expect(
        classifyEventRelevance(slugEvent, [company], NO_USER_PROFILE),
      ).toEqual({ tier: "none", matched: [] });
    }
  });

  it("lists a company once, under link, when both link and title would otherwise match", () => {
    const event: RelevanceEvent = {
      ...BLANK_EVENT,
      name: "Acme Robotics Demo Night",
      url: "https://acme-robotics.com/events/demo-night",
    };
    const company = keptCompany({ websiteHost: "acme-robotics.com" });

    expect(classifyEventRelevance(event, [company], NO_USER_PROFILE)).toEqual({
      tier: "possible",
      matched: [{ company: "Acme Robotics", evidence: "link" }],
    });
  });
});

/**
 * A fixture set mirroring the live mix of Kept companies and Events, per Ticket #470's
 * Acceptance Criteria: an AI lab, a dev-tools company, a fintech, a company named with a
 * generic suffix like "Cognition AI" and one like "Acme Labs, Inc.", and the stoplist names
 * themselves. This is the regression the Ticket exists for: on `dev.rolodeck.test@gmail.com`,
 * 17 Kept companies against the live Events gave zero Possible matches.
 */
describe("classifyEventRelevance: a live-sized fixture mix", () => {
  const KEPT_MIX: RelevanceKeptCompany[] = [
    keptCompany({
      name: "Cognition AI",
      nameKey: "cognition ai",
      sector: "ai-ml",
    }),
    keptCompany({
      name: "Windsurf",
      nameKey: "windsurf",
      sector: "developer-tools",
    }),
    keptCompany({
      name: "Mondly",
      nameKey: "mondly",
      sector: "fintech",
      websiteHost: "mondly.com",
    }),
    // Reduces to the distinctive name "Acme" — four characters, under the floor — so this one
    // is never matched by title, venue or slug. It still belongs in the mix: the Ticket's own
    // example of a suffix that does *not* end up matchable once reduced.
    keptCompany({
      name: "Acme Labs, Inc.",
      nameKey: "acme labs, inc.",
      sector: "hardware-robotics",
    }),
    keptCompany({ name: "Scale", nameKey: "scale", sector: "other" }),
    keptCompany({ name: "Ramp", nameKey: "ramp", sector: "other" }),
    keptCompany({ name: "Mercury", nameKey: "mercury", sector: "other" }),
    keptCompany({ name: "Open", nameKey: "open", sector: "other" }),
    keptCompany({ name: "Notion", nameKey: "notion", sector: "other" }),
    ...Array.from({ length: 8 }, (_, index) =>
      keptCompany({
        name: `Filler Startup ${index}`,
        nameKey: `filler startup ${index}`,
        sector: "other",
      }),
    ),
  ];

  it("Keeps exactly 17 companies, the Ticket's own regression size", () => {
    expect(KEPT_MIX).toHaveLength(17);
  });

  const FIXTURE_EVENTS: RelevanceEvent[] = [
    {
      name: "Cognition x Windsurf Demo Night",
      url: "https://example.com/cognition-windsurf-demo-night",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "An Evening Mixer",
      url: "https://example.com/evening-mixer",
      location: "Cognition HQ, 1 Market St, San Francisco, CA",
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "A Totally Unrelated Mixer",
      url: "https://luma.com/mondly-demo-day",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "A Totally Unrelated Mixer",
      url: "https://lu.ma/mondly-launch",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "A Founders Mixer",
      url: "https://events.mondly.com/mixer",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "Acme Demo Day",
      url: "https://example.com/acme-demo-day",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "Scale your team with Ramp and Mercury",
      url: "https://example.com/scale-ramp-mercury",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "An Open and Notion Discussion",
      url: "https://example.com/open-notion-discussion",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
    {
      name: "Earnings Season Recap",
      url: "https://example.com/earnings-recap",
      location: null,
      keptAttendees: [],
      attendees: [{ name: "Windsurf", sector: "developer-tools" }],
    },
    {
      name: "Unrelated Biotech Panel",
      url: "https://example.com/biotech-panel",
      location: null,
      keptAttendees: [],
      attendees: [{ name: "Random Biotech Co", sector: "health-bio" }],
    },
    {
      name: "A Founders Dinner",
      url: "https://example.com/founders-dinner",
      location: null,
      keptAttendees: ["Mondly"],
      attendees: [],
    },
    {
      name: "A Totally Unrelated Happy Hour",
      url: "https://example.com/happy-hour",
      location: null,
      keptAttendees: [],
      attendees: [],
    },
  ];

  it("has at least a dozen fixture Events", () => {
    expect(FIXTURE_EVENTS.length).toBeGreaterThanOrEqual(12);
  });

  it("is confirmed for the Event with a stored Attendance", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[10]!, KEPT_MIX, NO_USER_PROFILE)
        .tier,
    ).toBe("confirmed");
  });

  it("is possible by title for 'Cognition x Windsurf Demo Night'", () => {
    const relevance = classifyEventRelevance(
      FIXTURE_EVENTS[0]!,
      KEPT_MIX,
      NO_USER_PROFILE,
    );

    expect(relevance.tier).toBe("possible");
    expect(relevance.matched).toEqual(
      expect.arrayContaining([
        { company: "Cognition AI", evidence: "title" },
        { company: "Windsurf", evidence: "title" },
      ]),
    );
  });

  it("is possible by venue for an Event at Cognition's own HQ", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[1]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({
      tier: "possible",
      matched: [{ company: "Cognition AI", evidence: "venue" }],
    });
  });

  it("is possible by slug on a luma.com and a lu.ma Event for the same company", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[2]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({
      tier: "possible",
      matched: [{ company: "Mondly", evidence: "slug" }],
    });
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[3]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({
      tier: "possible",
      matched: [{ company: "Mondly", evidence: "slug" }],
    });
  });

  it("is possible by link for a subdomain of Mondly's own website", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[4]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({
      tier: "possible",
      matched: [{ company: "Mondly", evidence: "link" }],
    });
  });

  it("is none for 'Acme Demo Day': 'Acme Labs, Inc.' reduces below the floor", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[5]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({ tier: "none", matched: [] });
  });

  it("is none for ordinary-word titles naming only stoplisted companies", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[6]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({ tier: "none", matched: [] });
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[7]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({ tier: "none", matched: [] });
  });

  it("is loose for an unKept attendee sharing a Kept Sector", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[8]!, KEPT_MIX, NO_USER_PROFILE)
        .tier,
    ).toBe("loose");
  });

  it("is none for an unrelated Sector and for a Totally Unrelated Happy Hour", () => {
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[9]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({ tier: "none", matched: [] });
    expect(
      classifyEventRelevance(FIXTURE_EVENTS[11]!, KEPT_MIX, NO_USER_PROFILE),
    ).toEqual({ tier: "none", matched: [] });
  });

  it("yields at least one Possible Event across the fixture — the regression this Ticket exists for", () => {
    const possibleEvents = FIXTURE_EVENTS.filter(
      (event) =>
        classifyEventRelevance(event, KEPT_MIX, NO_USER_PROFILE).tier ===
        "possible",
    );

    expect(possibleEvents.length).toBeGreaterThan(0);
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
      matched: [{ company: "Unkept Fintech Co", evidence: "sector" }],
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
      matched: [{ company: "Climate Co", evidence: "sector" }],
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
    location: null,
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
      matched: [{ company: "Loosely Related Co", evidence: "sector" }],
    });
  });

  it("is none when nothing applies", () => {
    expect(classifyEventRelevance(BLANK_EVENT, [], NO_USER_PROFILE)).toEqual({
      tier: "none",
      matched: [],
    });
  });
});
