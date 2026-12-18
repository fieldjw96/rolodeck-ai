// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";

import type {
  JobPostingInput,
  LinkedBoardProvider,
} from "../../db/opening-input";
import { readJobBoardFixture } from "../testing/fixtures";
import { parseJobBoard } from "./job-postings";

/**
 * Every assertion below is against a response committed byte-for-byte as the provider served it
 * on 2026-11-30, captured with `curl` from the URL in its `.meta.json`. Three real boards, each
 * one found from a link on the company's own site rather than guessed:
 *
 * - Ashby, Sentry — `sentry.io/careers` links `jobs.ashbyhq.com/sentry`;
 * - Greenhouse, Netlify — `netlify.com/careers` links `boards.greenhouse.io/netlify`;
 * - Lever, Wealthfront — `wealthfront.com/careers` links `jobs.lever.co/wealthfront`.
 *
 * A hand-written board response would test the hand-writing. What is written by hand here is
 * only the hostile case: a response whose shape has changed, which no live board serves.
 */

type Board = { readonly postings: readonly JobPostingInput[] };

const boards = new Map<string, Board>();

const posting = (provider: LinkedBoardProvider, externalId: string) => {
  const found = boards
    .get(provider)
    ?.postings.find((candidate) => candidate.externalId === externalId);

  expect(
    found,
    `${provider} fixture must still state ${externalId}`,
  ).toBeDefined();
  return found!;
};

beforeAll(async () => {
  for (const [provider, board] of [
    ["ashby", "sentry"],
    ["greenhouse", "netlify"],
    ["lever", "wealthfront"],
  ] as const) {
    const fixture = await readJobBoardFixture(provider, board);
    const parsed = parseJobBoard(provider, fixture.body);

    expect(parsed.success, `${provider} must parse`).toBe(true);
    if (parsed.success) {
      expect(parsed.rejections).toEqual([]);
      boards.set(provider, { postings: parsed.postings });
    }
  }
});

describe("Ashby's public job posting API", () => {
  it("reads every listed posting, and nothing that is not listed", () => {
    const postings = boards.get("ashby")!.postings;

    expect(postings.length).toBe(40);
    expect(postings.every((one) => one.provider === "ashby")).toBe(true);
  });

  it("maps employmentType, and takes the posting's URL as both its link and its id", () => {
    const one = posting(
      "ashby",
      "https://jobs.ashbyhq.com/sentry/81f09568-da7d-4ed1-8283-614f846c9b00",
    );

    expect(one).toMatchObject({
      title: "Staff Software Engineer, AI Platform",
      location: "San Francisco, California",
      employmentType: "full-time",
      isInternship: false,
      isBayArea: true,
      url: "https://jobs.ashbyhq.com/sentry/81f09568-da7d-4ed1-8283-614f846c9b00",
    });
    expect(one.postedAt?.toISOString()).toBe("2026-09-22T18:21:27.232Z");
  });

  it("tags an internship the board itself calls full-time, from the title", () => {
    // The case this rule exists for, and a real one: Sentry publishes its 2027 summer internship
    // with `employmentType: "FullTime"`. A first-year reading the Catalogue wants it.
    const intern = posting(
      "ashby",
      "https://jobs.ashbyhq.com/sentry/fa522ac5-fc9f-4ce1-a191-842496a235a2",
    );

    expect(intern).toMatchObject({
      title: "Software Engineer, Intern (Summer 2027)",
      employmentType: "full-time",
      isInternship: true,
      // Vienna. The two tags are independent: an internship anywhere is still an internship.
      isBayArea: false,
    });
  });

  it("drops a posting the board holds but does not list", () => {
    const body = {
      jobs: [
        {
          title: "Private role",
          jobUrl: "https://jobs.ashbyhq.com/sentry/private",
          isListed: false,
          employmentType: "FullTime",
        },
        {
          title: "Listed role",
          jobUrl: "https://jobs.ashbyhq.com/sentry/listed",
          isListed: true,
          employmentType: "Intern",
        },
      ],
    };

    const parsed = parseJobBoard("ashby", body);

    expect(parsed.success && parsed.postings.map((one) => one.title)).toEqual([
      "Listed role",
    ]);
    expect(parsed.success && parsed.postings[0]?.employmentType).toBe(
      "internship",
    );
  });

  it.each([
    ["FullTime", "full-time"],
    ["PartTime", "part-time"],
    ["Intern", "internship"],
    ["Contract", "contract"],
    ["Temporary", "temporary"],
    // A type Ashby adds tomorrow is `unknown`, which is what that value is for.
    ["Apprenticeship", "unknown"],
  ])("maps employmentType %s to %s", (stated, expected) => {
    const parsed = parseJobBoard("ashby", {
      jobs: [
        {
          title: "A role",
          jobUrl: "https://jobs.ashbyhq.com/sentry/one",
          isListed: true,
          employmentType: stated,
        },
      ],
    });

    expect(parsed.success && parsed.postings[0]?.employmentType).toBe(expected);
  });
});

describe("Greenhouse's job board API", () => {
  it("reads every posting, with the employment type it states: none", () => {
    const postings = boards.get("greenhouse")!.postings;

    expect(postings.length).toBe(5);
    expect(postings.every((one) => one.employmentType === "unknown")).toBe(
      true,
    );
  });

  it("takes the numeric id as the external id, absolute_url as the link, updated_at as the date", () => {
    const one = posting("greenhouse", "8859322002");

    expect(one).toMatchObject({
      provider: "greenhouse",
      title: "Senior Staff Data Scientist",
      location: "Remote",
      employmentType: "unknown",
      isInternship: false,
      // "Remote" is not a Bay Area city, and is not claimed to be one.
      isBayArea: false,
      url: "https://job-boards.greenhouse.io/netlify/jobs/8859322002",
    });
    expect(one.postedAt?.toISOString()).toBe("2026-11-18T16:30:11.000Z");
  });
});

describe("Lever's postings API", () => {
  it("reads every posting from the bare array it answers with", () => {
    const postings = boards.get("lever")!.postings;

    expect(postings.length).toBe(18);
    expect(postings.every((one) => one.provider === "lever")).toBe(true);
  });

  it("maps the commitment, reads the category's location, and takes createdAt in milliseconds", () => {
    const one = posting("lever", "f5a0963a-ca1a-4140-b9e6-dbf6072093fe");

    expect(one).toMatchObject({
      title: "Backend Engineer",
      location: "Palo Alto, CA",
      employmentType: "full-time",
      isInternship: false,
      isBayArea: true,
      url: "https://jobs.lever.co/wealthfront/f5a0963a-ca1a-4140-b9e6-dbf6072093fe",
    });
    expect(one.postedAt?.getTime()).toBe(1694459515474);
  });

  it("reads a Bay Area city stated with something after it", () => {
    // "Palo Alto, CA (Open to US-based Remote)" — `cityOf` reads the city before the first comma,
    // the same way it reads a Company Profile's own location.
    expect(
      posting("lever", "35cbe2ef-d92b-40cf-84c2-c51d8647782c"),
    ).toMatchObject({
      location: "Palo Alto, CA (Open to US-based Remote)",
      isBayArea: true,
    });
  });

  it.each([
    ["Full-time", "full-time"],
    ["Full Time", "full-time"],
    ["full_time", "full-time"],
    ["Part-time", "part-time"],
    ["Intern", "internship"],
    ["Internship", "internship"],
    ["Contract", "contract"],
    ["Temporary", "temporary"],
    // A commitment naming none of the types is `unknown`, never a guess.
    ["Seasonal", "unknown"],
    ["", "unknown"],
  ])("maps the commitment %s to %s", (commitment, expected) => {
    const parsed = parseJobBoard("lever", [
      {
        id: "one",
        text: "A role",
        hostedUrl: "https://jobs.lever.co/wealthfront/one",
        createdAt: 1_700_000_000_000,
        categories: { commitment, location: "San Francisco, CA" },
      },
    ]);

    expect(parsed.success && parsed.postings[0]?.employmentType).toBe(expected);
    expect(parsed.success && parsed.postings[0]?.isInternship).toBe(
      expected === "internship",
    );
  });

  it("states no commitment or location at all without failing", () => {
    const parsed = parseJobBoard("lever", [
      {
        id: "one",
        text: "A role",
        hostedUrl: "https://jobs.lever.co/wealthfront/one",
        createdAt: null,
        categories: null,
      },
    ]);

    expect(parsed.success && parsed.postings[0]).toMatchObject({
      employmentType: "unknown",
      location: null,
      isBayArea: false,
      postedAt: null,
    });
  });
});

describe("a board that has changed shape", () => {
  it.each([
    ["ashby", { jobs: {} }, "jobs"],
    ["greenhouse", { postings: [] }, "jobs"],
    ["lever", { postings: [] }, "(root)"],
  ] as const)(
    "rejects %s's response, naming the field",
    (provider, body, field) => {
      const parsed = parseJobBoard(provider, body);

      expect(parsed.success).toBe(false);
      expect(!parsed.success && parsed.rejection.field).toBe(field);
    },
  );

  it("costs one posting rather than the board when one posting is wrong", () => {
    const parsed = parseJobBoard("lever", [
      {
        id: "good",
        text: "A role",
        hostedUrl: "https://jobs.lever.co/wealthfront/good",
        createdAt: 1_700_000_000_000,
        categories: { commitment: "Full-time", location: "San Francisco, CA" },
      },
      {
        id: "bad",
        text: "A role nobody can apply for",
        // The check constraint on the column says the same; this is the Zod half.
        hostedUrl: "javascript:alert(1)",
        createdAt: 1_700_000_000_000,
        categories: null,
      },
    ]);

    expect(
      parsed.success && parsed.postings.map((one) => one.externalId),
    ).toEqual(["good"]);
    expect(parsed.success && parsed.rejections).toMatchObject([
      { field: "url" },
    ]);
  });

  it("rejects a posting whose date cannot be read, naming postedAt", () => {
    const parsed = parseJobBoard("greenhouse", {
      jobs: [
        {
          id: 1,
          title: "A role",
          absolute_url: "https://job-boards.greenhouse.io/netlify/jobs/1",
          updated_at: "the day before yesterday",
        },
      ],
    });

    expect(parsed.success && parsed.rejections).toMatchObject([
      { field: "postedAt" },
    ]);
  });

  it("rejects a posting with a blank title, naming title", () => {
    const parsed = parseJobBoard("ashby", {
      jobs: [
        {
          title: "   ",
          jobUrl: "https://jobs.ashbyhq.com/sentry/one",
          isListed: true,
          employmentType: "FullTime",
        },
      ],
    });

    expect(parsed.success && parsed.rejections).toMatchObject([
      { field: "title" },
    ]);
  });
});
