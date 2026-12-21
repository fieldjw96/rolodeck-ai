// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { HnPosting } from "./hn-hiring";
import { parseWhoIsHiringThread } from "./hn-hiring";
import {
  matchPostingsToProfiles,
  type HiringMatchProfile,
} from "./hn-hiring-match";

/**
 * Which postings become an Open role, under docs/adr/0028's identity rule. Pure, with the four
 * cases the Ticket names: a name match, a website match, a website mismatch, and no match.
 * See docs/adr/0037.
 */

/** A posting built the way the parser builds one, so the fields under test are the real ones. */
function postingOf(
  firstLine: string,
  links: readonly string[] = [],
): HnPosting {
  const result = parseWhoIsHiringThread({
    id: 1,
    children: [
      {
        id: 7,
        parent_id: 1,
        created_at: "2026-12-01T16:02:00.000Z",
        text:
          firstLine +
          links
            .map((link) => `<p><a href="${link}" rel="nofollow">${link}</a>`)
            .join(""),
      },
    ],
  });

  if (!result.success || result.postings[0] === undefined) {
    throw new Error(`"${firstLine}" did not parse as a posting`);
  }

  return result.postings[0];
}

const profile = (
  profileId: string,
  nameKey: string,
  websiteHost: string | null = null,
): HiringMatchProfile => ({ profileId, nameKey, websiteHost });

const ACME = postingOf("Acme | Senior Engineer | San Francisco, CA");

describe("matching a posting to a Company Profile", () => {
  it("attaches it where the posting's name key equals the Profile's name_key", () => {
    const matches = matchPostingsToProfiles(
      [ACME],
      [profile("a", "acme"), profile("b", "widgets")],
    );

    expect(matches.matched).toEqual([
      { posting: ACME, profileId: "a", on: "name" },
    ]);
    expect(matches.websiteMismatches).toBe(0);
    expect(matches.unmatched).toBe(0);
  });

  it("attaches it where a link in the posting shares the Profile's website host", () => {
    // The name does not match at all: "Acme Robotics" is not "acme", and the host is what says
    // these are one company.
    const posting = postingOf("Acme Robotics | Engineer | San Francisco, CA", [
      "https://www.acme.com/careers",
    ]);

    const matches = matchPostingsToProfiles(
      [posting],
      [profile("a", "acme", "acme.com")],
    );

    expect(matches.matched).toEqual([
      { posting, profileId: "a", on: "website" },
    ]);
    expect(matches.unmatched).toBe(0);
  });

  it("does not attach it where the posting links one host and the Profile states another", () => {
    const posting = postingOf("Camber | Engineer | New York, NY", [
      "https://camber.health/jobs",
    ]);

    const matches = matchPostingsToProfiles(
      [posting],
      [profile("a", "camber", "cambercloud.com")],
    );

    expect(matches.matched).toEqual([]);
    expect(matches.websiteMismatches).toBe(1);
    expect(matches.unmatched).toBe(0);
  });

  it("attaches a name match whose Profile states no website, whatever the posting links", () => {
    const posting = postingOf("Acme | Engineer | San Francisco, CA", [
      "https://acme.example/careers",
    ]);

    const matches = matchPostingsToProfiles(
      [posting],
      [profile("a", "acme", "somewhere-else.com"), profile("b", "acme", null)],
    );

    expect(matches.matched).toEqual([{ posting, profileId: "b", on: "name" }]);
    expect(matches.websiteMismatches).toBe(0);
  });

  it("counts a posting that matches nothing, and stores nothing for it", () => {
    const matches = matchPostingsToProfiles([ACME], [profile("b", "widgets")]);

    expect(matches.matched).toEqual([]);
    expect(matches.unmatched).toBe(1);
    expect(matches.websiteMismatches).toBe(0);
  });

  it("creates no Company Profile for a posting, ever: an empty Catalogue matches nothing", () => {
    expect(matchPostingsToProfiles([ACME], [])).toEqual({
      matched: [],
      websiteMismatches: 0,
      unmatched: 1,
    });
  });

  it("reads a Profile whose website is a platform page as stating no host", () => {
    // docs/adr/0028 rule 1: a Source that linked its own directory page states nothing about
    // which company this is, so it must not match a posting that links the same directory.
    const posting = postingOf("Acme | Engineer | San Francisco, CA", [
      "https://www.ycombinator.com/companies/acme",
    ]);

    const matches = matchPostingsToProfiles(
      [posting],
      [profile("a", "acme", "ycombinator.com")],
    );

    expect(matches.matched).toEqual([{ posting, profileId: "a", on: "name" }]);
  });

  it("attaches a posting matching several Siblings to the lowest profile id, every time", () => {
    const first = matchPostingsToProfiles(
      [ACME],
      [profile("b", "acme"), profile("a", "acme")],
    );
    const again = matchPostingsToProfiles(
      [ACME],
      [profile("a", "acme"), profile("b", "acme")],
    );

    expect(first.matched[0]?.profileId).toBe("a");
    expect(again.matched[0]?.profileId).toBe("a");
  });

  it("prefers the website match over a name match somewhere else", () => {
    const posting = postingOf("Acme | Engineer | San Francisco, CA", [
      "https://acme-robotics.com/jobs",
    ]);

    const matches = matchPostingsToProfiles(
      [posting],
      [
        profile("a", "acme", null),
        profile("b", "acme robotics", "acme-robotics.com"),
      ],
    );

    expect(matches.matched).toEqual([
      { posting, profileId: "b", on: "website" },
    ]);
  });
});
