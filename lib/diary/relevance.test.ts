import { describe, expect, it } from "vitest";

import {
  classifyEventRelevance,
  sectorsOfInterest,
  type AttendingCompanyForRelevance,
  type EventForRelevance,
  type KeptCompanyForRelevance,
} from "./relevance";

const event = (
  overrides: Partial<EventForRelevance> = {},
): EventForRelevance => ({
  name: "Founders Mixer",
  url: "https://example.com/mixer",
  keptAttendees: [],
  attendees: [],
  ...overrides,
});

const kept = (
  overrides: Partial<KeptCompanyForRelevance> = {},
): KeptCompanyForRelevance => ({
  name: "Acme Robotics",
  websiteHosts: [],
  sector: "hardware-robotics",
  ...overrides,
});

const attendee = (
  overrides: Partial<AttendingCompanyForRelevance> = {},
): AttendingCompanyForRelevance => ({
  name: "Quiet Co",
  sector: "fintech",
  ...overrides,
});

describe("classifyEventRelevance: confirmed", () => {
  it("is confirmed whenever a Kept Attendance is stated, naming it by evidence attendance", () => {
    const result = classifyEventRelevance(
      event({ keptAttendees: ["Sprocket", "Quiet Co"] }),
      [],
      new Set(),
    );

    expect(result).toEqual({
      tier: "confirmed",
      matched: [
        { company: "Sprocket", evidence: "attendance" },
        { company: "Quiet Co", evidence: "attendance" },
      ],
    });
  });

  it("outranks a Possible or Loosely-linked match the same Event could also earn", () => {
    const acme = kept({ name: "Acme Robotics" });

    const result = classifyEventRelevance(
      event({
        keptAttendees: ["Acme Robotics"],
        name: "Acme Robotics Demo Night",
        attendees: [attendee({ sector: acme.sector })],
      }),
      [acme],
      new Set(["hardware-robotics"]),
    );

    expect(result.tier).toBe("confirmed");
  });
});

describe("classifyEventRelevance: possible", () => {
  it("matches a Kept company's full name as a whole-word phrase in the title", () => {
    const result = classifyEventRelevance(
      event({ name: "Acme Robotics Demo Night" }),
      [kept({ name: "Acme Robotics" })],
      new Set(),
    );

    expect(result).toEqual({
      tier: "possible",
      matched: [{ company: "Acme Robotics", evidence: "title" }],
    });
  });

  it("never matches on a single token of a multi-word Kept name", () => {
    const result = classifyEventRelevance(
      event({ name: "Acme Robotics Demo Night" }),
      [kept({ name: "Acme Robotics Labs" })],
      new Set(),
    );

    expect(result).toEqual({ tier: "none", matched: [] });
  });

  it("does not match a stoplisted name on the title alone", () => {
    const result = classifyEventRelevance(
      event({ name: "Scale your team with AI" }),
      [kept({ name: "Scale", websiteHosts: [] })],
      new Set(),
    );

    expect(result).toEqual({ tier: "none", matched: [] });
  });

  it("matches a stoplisted name once the host evidence also holds", () => {
    const result = classifyEventRelevance(
      event({ name: "Scale your team with AI", url: "https://scale.com/ai-night" }),
      [kept({ name: "Scale", websiteHosts: ["scale.com"] })],
      new Set(),
    );

    expect(result.tier).toBe("possible");
    expect(result.matched).toEqual(
      expect.arrayContaining([
        { company: "Scale", evidence: "link" },
        { company: "Scale", evidence: "title" },
      ]),
    );
  });

  it("never reads a luma.com URL as a host match, even for a company stating that host", () => {
    const result = classifyEventRelevance(
      event({ url: "https://luma.com/abc123" }),
      [kept({ name: "Lumatech", websiteHosts: ["luma.com"] })],
      new Set(),
    );

    expect(result).toEqual({ tier: "none", matched: [] });
  });

  it("matches a Kept company's own-site URL as a host match", () => {
    const result = classifyEventRelevance(
      event({ url: "https://www.acme-robotics.com/event" }),
      [kept({ name: "Acme Robotics", websiteHosts: ["acme-robotics.com"] })],
      new Set(),
    );

    expect(result).toEqual({
      tier: "possible",
      matched: [{ company: "Acme Robotics", evidence: "link" }],
    });
  });

  it("never matches a name shorter than five characters on the title", () => {
    const result = classifyEventRelevance(
      event({ name: "Vite launch night" }),
      [kept({ name: "Vite" })],
      new Set(),
    );

    expect(result).toEqual({ tier: "none", matched: [] });
  });
});

describe("classifyEventRelevance: loosely linked", () => {
  it("is loose when an attendee, Kept or not, shares a Sector the reader cares about", () => {
    const result = classifyEventRelevance(
      event({ attendees: [attendee({ name: "Unkept Fintech Co", sector: "fintech" })] }),
      [kept({ sector: "fintech" })],
      new Set(["fintech"]),
    );

    expect(result).toEqual({
      tier: "loose",
      matched: [{ company: "Unkept Fintech Co", evidence: "sector", sector: "fintech" }],
    });
  });

  it("is none when the only attendee is in a Sector the reader does not care about", () => {
    const result = classifyEventRelevance(
      event({ attendees: [attendee({ name: "Unkept Biotech Co", sector: "health-bio" })] }),
      [kept({ sector: "fintech" })],
      new Set(["fintech"]),
    );

    expect(result).toEqual({ tier: "none", matched: [] });
  });

  it("is none when the Event has no attendees at all", () => {
    const result = classifyEventRelevance(event(), [kept({ sector: "fintech" })], new Set(["fintech"]));

    expect(result).toEqual({ tier: "none", matched: [] });
  });

  it("never treats Sector other as a link, even when it is in the interest set", () => {
    const result = classifyEventRelevance(
      event({ attendees: [attendee({ name: "Catch-all Co", sector: "other" })] }),
      [],
      new Set(["other"]),
    );

    expect(result).toEqual({ tier: "none", matched: [] });
  });
});

describe("sectorsOfInterest", () => {
  it("unions a reader's Kept companies' Sectors with their stated Sectors", () => {
    const sectors = sectorsOfInterest(
      [kept({ sector: "fintech" }), kept({ sector: "security" })],
      { sectors: ["ai-ml"], excludedSectors: [] },
    );

    expect([...sectors].sort()).toEqual(["ai-ml", "fintech", "security"]);
  });

  it("removes a Sector the reader has excluded from either half of the union", () => {
    const sectors = sectorsOfInterest([kept({ sector: "fintech" })], {
      sectors: ["fintech", "ai-ml"],
      excludedSectors: ["fintech"],
    });

    expect([...sectors]).toEqual(["ai-ml"]);
  });
});
