// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  captureSchema,
  employmentTypeIn,
  latestWhoIsHiringThread,
  parseWhoIsHiringThread,
  postingUrl,
  threadItemsUrl,
  visibleLines,
  websiteHostsIn,
  WHO_IS_HIRING_SEARCH_URL,
  type HnPosting,
} from "./hn-hiring";

/**
 * Reading the monthly Hacker News "Who is hiring?" thread, offline, against the two captures
 * committed in `db/fixtures/`: the `search_by_date` response that lists the monthly threads, and
 * the December 2026 thread's own `items` response. See docs/adr/0037.
 *
 * Both were captured with `curl` on 2026-12-18 and are committed byte-for-byte, with a
 * `.meta.json` recording the URL each came from. Nothing here touches the network.
 */

const fixture = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../../db/fixtures/${name}`, import.meta.url)),
    "utf8",
  );

const json = (name: string): unknown => JSON.parse(fixture(name)) as unknown;

const SEARCH = "hn-who-is-hiring-search";
const THREAD = "hn-who-is-hiring-december-2026";

const DECEMBER_THREAD_ID = 50716606;
/** The "Who wants to be hired?" thread posted the same minute, which must never be chosen. */
const WANTS_TO_BE_HIRED_ID = 50716605;

describe("the captures", () => {
  it.each([SEARCH, THREAD])("records where %s came from", (name) => {
    expect(captureSchema.parse(json(`${name}.meta.json`))).toEqual({
      sourceUrl: expect.stringContaining("https://hn.algolia.com/api/v1/"),
      capturedAt: "2026-12-18",
    });
  });

  it("captured the search from the URL the Source actually reads", () => {
    expect(captureSchema.parse(json(`${SEARCH}.meta.json`)).sourceUrl).toBe(
      WHO_IS_HIRING_SEARCH_URL,
    );
  });

  it("captured the thread from the URL the search chose", () => {
    expect(captureSchema.parse(json(`${THREAD}.meta.json`)).sourceUrl).toBe(
      threadItemsUrl(DECEMBER_THREAD_ID),
    );
  });
});

describe("choosing the thread", () => {
  it("takes the latest Who is hiring thread in the captured search", () => {
    const chosen = latestWhoIsHiringThread(json(`${SEARCH}.json`));

    expect(chosen).toEqual({
      success: true,
      thread: {
        id: DECEMBER_THREAD_ID,
        title: "Ask HN: Who is hiring? (December 2026)",
        createdAt: new Date("2026-12-01T16:01:40Z"),
      },
    });
  });

  it("never takes Who wants to be hired, posted the same minute by the same account", () => {
    // The capture carries four months of both threads, each pair sharing a `created_at` to the
    // second, so the title is the only thing separating them.
    const body = json(`${SEARCH}.json`) as { hits: { objectID: string }[] };

    expect(body.hits.map((hit) => hit.objectID)).toContain(
      String(WANTS_TO_BE_HIRED_ID),
    );

    const chosen = latestWhoIsHiringThread(body);
    expect(chosen.success && chosen.thread.id).not.toBe(WANTS_TO_BE_HIRED_ID);
  });

  it("takes the newest by its own timestamp rather than the order the API returned", () => {
    const chosen = latestWhoIsHiringThread({
      hits: [
        {
          objectID: "2",
          author: "whoishiring",
          title: "Ask HN: Who is hiring? (November 2026)",
          created_at_i: 1762099297,
        },
        {
          objectID: "9",
          author: "whoishiring",
          title: "Ask HN: Who is hiring? (December 2026)",
          created_at_i: 1764604900,
        },
      ],
    });

    expect(chosen.success && chosen.thread.id).toBe(9);
  });

  it("ignores a Who is hiring title posted by anybody else", () => {
    const chosen = latestWhoIsHiringThread({
      hits: [
        {
          objectID: "7",
          author: "someone-else",
          title: "Ask HN: Who is hiring? (December 2026)",
          created_at_i: 1764604900,
        },
      ],
    });

    expect(chosen.success).toBe(false);
  });

  it("names the query when the search lists no such thread", () => {
    const chosen = latestWhoIsHiringThread({ hits: [] });

    expect(chosen.success).toBe(false);
    expect(chosen.success === false && chosen.rejection.reason).toContain(
      WHO_IS_HIRING_SEARCH_URL,
    );
  });

  it("rejects a response whose own shape has changed, naming the field", () => {
    const chosen = latestWhoIsHiringThread({ results: [] });

    expect(chosen.success === false && chosen.rejection.field).toBe("hits");
  });
});

describe("a comment's visible lines", () => {
  it("reads a paragraph break and a typed newline alike, dropping blanks", () => {
    expect(
      visibleLines("Acme | Engineer<p>We do things.\n\nApply within."),
    ).toEqual(["Acme | Engineer", "We do things.", "Apply within."]);
  });

  it("decodes the entities Hacker News writes a first line with", () => {
    expect(
      visibleLines("Shepherd | ONSITE | San Francisco &amp; New York")[0],
    ).toBe("Shepherd | ONSITE | San Francisco & New York");
  });
});

describe("the links a posting states", () => {
  it("reads the href rather than the truncated label Hacker News renders", () => {
    expect(
      websiteHostsIn(
        '<a href="https:&#x2F;&#x2F;careers.acme.com&#x2F;jobs&#x2F;1" rel="nofollow">https:&#x2F;&#x2F;careers.acme.com&#x2F;jobs&#x2F;...</a>',
      ),
    ).toEqual(["careers.acme.com"]);
  });

  it("drops an applicant tracking system, a form and Hacker News itself", () => {
    expect(
      websiteHostsIn(
        '<a href="https://boards.greenhouse.io/acme">b</a>' +
          '<a href="https://jobs.ashbyhq.com/acme">a</a>' +
          '<a href="https://docs.google.com/forms/d/x">f</a>' +
          '<a href="https://news.ycombinator.com/item?id=1">h</a>',
      ),
    ).toEqual([]);
  });

  it("drops a platform host by the rule docs/adr/0028 already holds", () => {
    expect(
      websiteHostsIn(
        '<a href="https://www.linkedin.com/company/acme">l</a>' +
          '<a href="https://acme.vercel.app">v</a>' +
          '<a href="https://www.acme.com/careers">w</a>',
      ),
    ).toEqual(["acme.com"]);
  });
});

describe("the employment type a first line states", () => {
  it.each([
    ["Acme | Engineer | Full-time", "full-time"],
    ["Acme | Engineer | FULL TIME", "full-time"],
    ["Acme | Engineer | Part-time", "part-time"],
    ["Acme | Engineer | INTERNS (paid, Winter 2027)", "internship"],
    ["Acme | Engineer | Contract, hourly", "contract"],
    ["Acme | Engineer | Temporary", "temporary"],
    ["Acme | Engineer | San Francisco, CA", "unknown"],
    // The one it says first wins; the title rule still tags the internship.
    ["Acme | Berkeley, CA | Full time + Internships", "full-time"],
  ])("reads %s as %s", (line, type) => {
    expect(employmentTypeIn(line)).toBe(type);
  });
});

/** The captured thread, parsed once: every assertion below is about the same real response. */
const parsed = parseWhoIsHiringThread(json(`${THREAD}.json`));

if (!parsed.success) {
  throw new Error(
    `the captured thread no longer parses: ${parsed.rejection.field}`,
  );
}

const posting = (commentId: number): HnPosting => {
  const found = parsed.postings.find((one) => one.commentId === commentId);

  if (found === undefined) {
    throw new Error(`the capture has no posting ${commentId}`);
  }

  return found;
};

describe("reading the captured thread", () => {
  it("reads only the thread's own top-level comments", () => {
    const body = json(`${THREAD}.json`) as {
      id: number;
      children: { parent_id: number }[];
    };

    const topLevel = body.children.filter(
      (child) => child.parent_id === body.id,
    );

    expect(topLevel).toHaveLength(234);
    expect(parsed.postings.length + parsed.rejections.length).toBe(
      topLevel.length,
    );
  });

  it("reads most of them as a posting, and says so about the rest", () => {
    expect(parsed.postings).toHaveLength(215);
    expect(parsed.rejections).toHaveLength(19);
  });

  it("names the comment id on every rejection, so one can be acted on", () => {
    for (const rejection of parsed.rejections) {
      expect(rejection.commentId).toBeGreaterThan(0);
      expect(rejection.reason.length).toBeGreaterThan(0);
    }
  });

  it("links each posting to its own comment and keeps the comment's time", () => {
    expect(posting(50716634).input.url).toBe(
      "https://news.ycombinator.com/item?id=50716634",
    );
    expect(posting(50716634).input.postedAt).toEqual(
      new Date("2026-12-01T16:02:49.000Z"),
    );
    expect(posting(50716634).input.externalId).toBe("50716634");
    expect(posting(50716634).input.provider).toBe("hacker-news");
  });

  it("drops a trailing parenthetical from the company name", () => {
    expect(posting(50716634).companyName).toBe("Shepherd");
    expect(posting(50716634).companyNameKey).toBe("shepherd");
    expect(posting(50716965).companyName).toBe("Mesmer");
    expect(posting(50717876).companyName).toBe("TrueBiz");
  });

  it("takes the role field as the title and leaves the work mode out of the location", () => {
    expect(posting(50716636).companyName).toBe("We The Flywheel");
    expect(posting(50716636).input.title).toBe("Agentic QA Engineer");
    expect(posting(50716636).input.location).not.toContain("REMOTE");
  });

  it("falls back to the first line after the company where no role field is stated", () => {
    // "Shepherd (Series B) | ONSITE | San Francisco, CA & New York City, NY" names no role.
    expect(posting(50716634).input.title).toBe(
      "ONSITE | San Francisco, CA & New York City, NY",
    );
  });

  it("keeps the location verbatim", () => {
    expect(posting(50716829).input.location).toBe(
      "Dayton, OH | Full-time | $80K–$120K + equity",
    );
    expect(posting(50717006).input.location).toContain(
      "New York, NY; open to NYC metro",
    );
  });

  it("keeps every first-line field that is not the company, the role or a work-mode token", () => {
    const result = parseWhoIsHiringThread({
      id: 1,
      children: [
        {
          id: 7,
          parent_id: 1,
          created_at: "2026-12-01T16:02:00.000Z",
          text: "Acme | DevOps Engineer | REMOTE | $150k-$200k | Full-time | https://acme.example/jobs",
        },
      ],
    });

    expect(result.success && result.postings[0]?.input.title).toBe(
      "DevOps Engineer",
    );
    expect(result.success && result.postings[0]?.input.location).toBe(
      "$150k-$200k | Full-time | https://acme.example/jobs",
    );
    expect(result.success && result.postings[0]?.input.employmentType).toBe(
      "full-time",
    );
  });

  it("states no location where the first line names nowhere", () => {
    const locations = parsed.postings.filter(
      (one) => one.input.location === null,
    );

    expect(locations.length).toBeGreaterThan(0);
    for (const one of locations) {
      expect(one.input.location).toBeNull();
    }
  });

  it("tags an internship by the shared title rule", () => {
    expect(posting(50716810).input.title).toBe("Software Engineer Intern");
    expect(posting(50716810).input.isInternship).toBe(true);
    expect(posting(50716810).input.employmentType).toBe("internship");
  });

  it("tags the Bay Area with isBayArea, on the location text", () => {
    expect(posting(50716634).input.isBayArea).toBe(true);
    expect(posting(50716829).input.isBayArea).toBe(false);
  });

  it("rejects an edit notice, a sentence and a first field with no letters in it", () => {
    const rejected = new Set(
      parsed.rejections.map((rejection) => rejection.commentId),
    );

    // "I might just be adding to the enshittification, but people just don't care anymore…"
    expect(rejected.has(50723233)).toBe(true);
    // "CLOSED: we are no longer accepting applications…"
    expect(rejected.has(50726196)).toBe(true);
    // A first field of "."
    expect(rejected.has(50826948)).toBe(true);
  });
});

describe("a posting whose first field is not a company", () => {
  const read = (text: string) =>
    parseWhoIsHiringThread({
      id: 1,
      children: [
        { id: 7, parent_id: 1, created_at: "2026-12-01T16:02:00.000Z", text },
      ],
    });

  it("is a rejection naming the comment id", () => {
    const result = read("UPDATE (Nov 13): the role below is filled.<p>Thanks.");

    expect(result.success && result.postings).toEqual([]);
    expect(result.success && result.rejections).toEqual([
      {
        commentId: 7,
        field: "companyName",
        reason: expect.stringContaining("edit notice"),
        raw: "UPDATE (Nov 13): the role below is filled.",
      },
    ]);
  });

  it("is not a rejection when the first field is an ordinary company name", () => {
    const result = read("Acme | Senior Engineer | San Francisco, CA");

    expect(result.success && result.rejections).toEqual([]);
    expect(result.success && result.postings[0]?.companyName).toBe("Acme");
  });
});

describe("a thread response", () => {
  it("skips a comment that is a reply rather than a posting", () => {
    const result = parseWhoIsHiringThread({
      id: 1,
      children: [
        {
          id: 7,
          parent_id: 5,
          created_at: "2026-12-01T16:02:00.000Z",
          text: "Acme | Engineer | San Francisco, CA",
        },
      ],
    });

    expect(result.success && result.postings).toEqual([]);
    expect(result.success && result.rejections).toEqual([]);
  });

  it("skips a deleted comment, which carries no text at all", () => {
    const result = parseWhoIsHiringThread({
      id: 1,
      children: [{ id: 7, parent_id: 1, created_at: null, text: null }],
    });

    expect(result.success && result.postings).toEqual([]);
    expect(result.success && result.rejections).toEqual([]);
  });

  it("is rejected whole when its own shape has changed, naming the field", () => {
    const result = parseWhoIsHiringThread({ id: 1, comments: [] });

    expect(result.success).toBe(false);
    expect(result.success === false && result.rejection.field).toBe("children");
  });
});

describe("one posting's permalink", () => {
  it("is the comment's own item page", () => {
    expect(postingUrl(50716634)).toBe(
      "https://news.ycombinator.com/item?id=50716634",
    );
  });
});
