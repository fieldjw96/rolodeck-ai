// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ProfileProvenance } from "../../db/provenance";
import { jobBoards, jobPostings, profiles } from "../../db/schema";
import { createScratchDb, type ScratchDb } from "../../db/testing/scratch-db";
import { boardApiUrl, type JobBoardClient } from "./job-board-fetch";
import {
  openingsRunFailed,
  readOpenRoles,
  summariseOpeningsRun,
  type OpeningsReport,
} from "./openings-run";
import type { TeamPageResponse, TeamSiteClient } from "./team-page-fetch";

/**
 * The Open roles run, end to end against a scratch Postgres, with both clients stubbed: what the
 * run asks for, in which order, and what it writes. See docs/adr/0029.
 *
 * Every client here records the URLs it was asked for, because the rule that matters most is
 * about a request *not* made: no board API URL is ever built from a company's name, so a company
 * whose pages link no board costs no board request at all.
 */

const NOW = new Date(Date.UTC(2026, 10, 30, 12));

const PROVENANCE: ProfileProvenance = {
  name: "scraped",
  description: "scraped",
  sector: "scraped",
  stage: "enriched",
  website: "scraped",
  location: null,
  founders: null,
  links: null,
};

let scratch: ScratchDb;

async function profile(name: string, website: string): Promise<string> {
  await scratch.reset();
  const [row] = await scratch.db
    .insert(profiles)
    .values({
      source: "ycombinator",
      name,
      description: `${name}, for the Open roles run tests.`,
      sector: "developer-tools",
      stage: "seed",
      website,
      provenance: PROVENANCE,
    })
    .returning({ id: profiles.id });

  return row!.id;
}

type Pages = Record<string, TeamPageResponse | undefined>;

function siteOf(pages: Pages): TeamSiteClient & { asked: string[] } {
  const asked: string[] = [];

  return {
    asked,
    get: async (url) => {
      asked.push(url);
      return (
        pages[url] ?? {
          kind: "failed",
          url,
          reason: "answered 404",
        }
      );
    },
  };
}

type Boards = Record<string, unknown>;

function boardsOf(bodies: Boards): JobBoardClient & { asked: string[] } {
  const asked: string[] = [];

  return {
    asked,
    get: async (provider, board) => {
      const url = boardApiUrl(provider, board);
      asked.push(url);
      const body = bodies[`${provider}/${board}`];

      return body === undefined
        ? { kind: "gone", url }
        : { kind: "body", url, body };
    },
  };
}

const page = (url: string, html: string): TeamPageResponse => ({
  kind: "page",
  url,
  html,
});

/** One Lever posting, in the shape Lever's own API answers with. */
const leverPosting = (id: string, text: string, commitment = "Full-time") => ({
  id,
  text,
  hostedUrl: `https://jobs.lever.co/acme/${id}`,
  createdAt: Date.UTC(2026, 9, 1),
  categories: { commitment, location: "San Francisco, CA" },
});

beforeAll(async () => {
  scratch = await createScratchDb();
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(jobPostings);
  await scratch.db.delete(jobBoards);
  await scratch.db.delete(profiles);
});

describe("readOpenRoles", () => {
  it("reads the board the homepage links, and stores what it lists", async () => {
    const acme = await profile("Acme", "https://acme.example/");
    const site = siteOf({
      "https://acme.example/": page(
        "https://acme.example/",
        '<a href="https://jobs.lever.co/acme">Careers</a>',
      ),
    });
    const boards = boardsOf({
      "lever/acme": [
        leverPosting("backend", "Backend Engineer"),
        leverPosting("intern", "Software Engineering Intern", "Internship"),
      ],
    });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, {
      site,
      boards,
      now: NOW,
    });

    expect(report).toMatchObject({
      taken: 1,
      boardsRead: 1,
      noLink: 0,
      postingsOpen: 2,
      postingsClosed: 0,
      internshipsOpen: 1,
      rejections: [],
      failures: [],
    });

    // The homepage linked the board, so no careers page was fetched.
    expect(site.asked).toEqual(["https://acme.example/"]);
    expect(boards.asked).toEqual([
      "https://api.lever.co/v0/postings/acme?mode=json",
    ]);

    await scratch.reset();
    expect(
      (await scratch.db.select().from(jobPostings)).map((one) => [
        one.title,
        one.isInternship,
        one.isBayArea,
      ]),
    ).toEqual([
      ["Backend Engineer", false, true],
      ["Software Engineering Intern", true, true],
    ]);
    expect(await scratch.db.select().from(jobBoards)).toMatchObject([
      {
        profileId: acme,
        provider: "lever",
        board: "acme",
        boardUrl: "https://acme.example/",
        checkedAt: NOW,
        status: "ok",
      },
    ]);
  });

  it("follows one careers page when the homepage links no board", async () => {
    await profile("Acme", "https://acme.example/");
    const site = siteOf({
      "https://acme.example/": page(
        "https://acme.example/",
        '<a href="/careers">Careers</a><a href="/jobs">Jobs</a>',
      ),
      "https://acme.example/careers": page(
        "https://acme.example/careers",
        '<a href="https://jobs.ashbyhq.com/acme">Apply</a>',
      ),
    });
    const boards = boardsOf({ "ashby/acme": { jobs: [] } });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, { site, boards, now: NOW });

    expect(report).toMatchObject({ boardsRead: 1, postingsOpen: 0 });
    // One page beyond the homepage, and only one: `/jobs` is never asked for.
    expect(site.asked).toEqual([
      "https://acme.example/",
      "https://acme.example/careers",
    ]);
    expect(boards.asked).toEqual([
      "https://api.ashbyhq.com/posting-api/job-board/acme",
    ]);
  });

  it("asks for no board at all for a Profile whose pages link none", async () => {
    // The rule of docs/adr/0029, asserted as a request not made: no board name is ever built
    // from a company's name, slug or domain, so there is nothing to ask for.
    await profile("Acme", "https://acme.example/");
    const site = siteOf({
      "https://acme.example/": page(
        "https://acme.example/",
        '<h1>Acme</h1><a href="/careers">Careers</a>',
      ),
      "https://acme.example/careers": page(
        "https://acme.example/careers",
        "<h1>Work at Acme</h1><p>Email jobs@acme.example</p>",
      ),
    });
    const boards = boardsOf({
      // Every board a guess at this company's name would have found, waiting to be asked for.
      "lever/acme": [leverPosting("backend", "Backend Engineer")],
      "ashby/acme": { jobs: [] },
      "greenhouse/acme": { jobs: [] },
    });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, { site, boards, now: NOW });

    expect(boards.asked).toEqual([]);
    expect(report).toMatchObject({ taken: 1, noLink: 1, boardsRead: 0 });

    await scratch.reset();
    expect(await scratch.db.select().from(jobBoards)).toEqual([]);
    expect(await scratch.db.select().from(jobPostings)).toEqual([]);
    // It is recorded as looked at, so the next run moves on to somebody else.
    expect(
      (
        await scratch.db.select({ at: profiles.boardSoughtAt }).from(profiles)
      )[0]?.at,
    ).toEqual(NOW);
  });

  it("counts a page robots.txt refused, and asks for no board", async () => {
    await profile("Acme", "https://acme.example/");
    const site = siteOf({
      "https://acme.example/": {
        kind: "disallowed",
        url: "https://acme.example/",
      },
    });
    const boards = boardsOf({ "lever/acme": [] });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, { site, boards, now: NOW });

    expect(report).toMatchObject({
      robotsRefused: 1,
      noLink: 0,
      boardsRead: 0,
    });
    expect(boards.asked).toEqual([]);
  });

  it("reuses a stored board without reading the company's site again", async () => {
    const acme = await profile("Acme", "https://acme.example/");
    await scratch.reset();
    await scratch.db.insert(jobBoards).values({
      profileId: acme,
      provider: "lever",
      board: "acme",
      boardUrl: "https://acme.example/careers",
      checkedAt: new Date(NOW.getTime() - 86_400_000),
      status: "ok",
    });

    const site = siteOf({});
    const boards = boardsOf({
      "lever/acme": [leverPosting("backend", "Backend Engineer")],
    });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, { site, boards, now: NOW });

    expect(site.asked).toEqual([]);
    expect(report).toMatchObject({ boardsRead: 1, postingsOpen: 1 });
    // The link it was found from survives the check that reused it.
    await scratch.reset();
    expect((await scratch.db.select().from(jobBoards))[0]?.boardUrl).toBe(
      "https://acme.example/careers",
    );
  });

  it("reads the site afresh for a board that was gone, so a company that moved ATS is found", async () => {
    const acme = await profile("Acme", "https://acme.example/");
    await scratch.reset();
    await scratch.db.insert(jobBoards).values({
      profileId: acme,
      provider: "lever",
      board: "old",
      boardUrl: "https://acme.example/careers",
      checkedAt: new Date(NOW.getTime() - 86_400_000),
      status: "gone",
    });

    const site = siteOf({
      "https://acme.example/": page(
        "https://acme.example/",
        '<a href="https://jobs.ashbyhq.com/acme">Careers</a>',
      ),
    });
    const boards = boardsOf({ "ashby/acme": { jobs: [] } });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, { site, boards, now: NOW });

    expect(site.asked).toEqual(["https://acme.example/"]);
    expect(report).toMatchObject({ boardsRead: 1 });

    await scratch.reset();
    expect(await scratch.db.select().from(jobBoards)).toMatchObject([
      { provider: "ashby", board: "acme", status: "ok" },
    ]);
  });

  it("marks a board that answered 404 gone, and closes its postings", async () => {
    await profile("Acme", "https://acme.example/");
    const site = siteOf({
      "https://acme.example/": page(
        "https://acme.example/",
        '<a href="https://jobs.lever.co/acme">Careers</a>',
      ),
    });

    await scratch.as("rolodeck_ingest");
    await readOpenRoles(scratch.db, {
      site,
      boards: boardsOf({
        "lever/acme": [leverPosting("backend", "Backend Engineer")],
      }),
      now: NOW,
    });

    const later = new Date(NOW.getTime() + 86_400_000);
    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, {
      site,
      // Nothing is configured for this board now, so the stub answers 404.
      boards: boardsOf({}),
      now: later,
    });

    expect(report).toMatchObject({
      boardGone: 1,
      postingsClosed: 1,
      boardsRead: 0,
    });

    await scratch.reset();
    expect(await scratch.db.select().from(jobBoards)).toMatchObject([
      { status: "gone", checkedAt: later },
    ]);
    expect((await scratch.db.select().from(jobPostings))[0]?.closedAt).toEqual(
      later,
    );
  });

  it("writes nothing for a board whose shape has changed, and says which field", async () => {
    await profile("Acme", "https://acme.example/");
    const site = siteOf({
      "https://acme.example/": page(
        "https://acme.example/",
        '<a href="https://jobs.lever.co/acme">Careers</a>',
      ),
    });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, {
      site,
      // Lever answering an object instead of an array: the shape has changed.
      boards: boardsOf({ "lever/acme": { postings: [] } }),
      now: NOW,
    });

    expect(report).toMatchObject({ boardsRead: 0, boardsFailed: 1 });
    expect(report.rejections).toMatchObject([
      { company: "Acme", field: "(root)" },
    ]);

    await scratch.reset();
    expect(await scratch.db.select().from(jobBoards)).toEqual([]);
  });

  it("keeps the postings a board stated beside the one it could not state", async () => {
    await profile("Acme", "https://acme.example/");
    const site = siteOf({
      "https://acme.example/": page(
        "https://acme.example/",
        '<a href="https://jobs.lever.co/acme">Careers</a>',
      ),
    });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, {
      site,
      boards: boardsOf({
        "lever/acme": [
          leverPosting("backend", "Backend Engineer"),
          { ...leverPosting("broken", "A role"), hostedUrl: "javascript:void" },
        ],
      }),
      now: NOW,
    });

    expect(report).toMatchObject({ boardsRead: 1, postingsOpen: 1 });
    expect(report.rejections).toMatchObject([
      { company: "Acme", field: "url" },
    ]);
  });

  it("takes at most the limit it is given, and one company's failure costs only itself", async () => {
    await profile("Acme", "https://acme.example/");
    await profile("Cog", "https://cog.example/");

    const site = siteOf({
      "https://acme.example/": {
        kind: "failed",
        url: "https://acme.example/",
        reason: "could not be reached: timed out",
      },
      "https://cog.example/": page(
        "https://cog.example/",
        '<a href="https://jobs.lever.co/cog">Careers</a>',
      ),
    });
    const boards = boardsOf({
      "lever/cog": [leverPosting("backend", "Backend Engineer")],
    });

    await scratch.as("rolodeck_ingest");
    const report = await readOpenRoles(scratch.db, { site, boards, now: NOW });

    expect(report).toMatchObject({
      taken: 2,
      boardsRead: 1,
      boardsFailed: 1,
      postingsOpen: 1,
    });
    expect(report.failures).toEqual([
      "Acme: https://acme.example/ could not be reached: timed out",
    ]);

    await scratch.as("rolodeck_ingest");
    expect(
      (await readOpenRoles(scratch.db, { site, boards, limit: 1, now: NOW }))
        .taken,
    ).toBe(1);
  });
});

describe("openingsRunFailed", () => {
  const report = (overrides: Partial<OpeningsReport>): OpeningsReport => ({
    taken: 0,
    noLink: 0,
    robotsRefused: 0,
    boardGone: 0,
    boardsRead: 0,
    boardsFailed: 0,
    postingsOpen: 0,
    postingsClosed: 0,
    internshipsOpen: 0,
    rejections: [],
    failures: [],
    ...overrides,
  });

  it("fails when every board request failed", () => {
    expect(openingsRunFailed(report({ taken: 3, boardsFailed: 3 }))).toBe(true);
  });

  it("does not fail a run where no company linked a board at all", () => {
    // The ordinary outcome: the Ticket measured 7 of 80 companies linking one.
    expect(openingsRunFailed(report({ taken: 80, noLink: 80 }))).toBe(false);
  });

  it("does not fail a run where a board answered, however little it listed", () => {
    expect(
      openingsRunFailed(report({ taken: 2, boardsRead: 1, boardsFailed: 1 })),
    ).toBe(false);
    expect(openingsRunFailed(report({ taken: 1, boardGone: 1 }))).toBe(false);
  });

  it("does not fail a run with nothing to take", () => {
    expect(openingsRunFailed(report({}))).toBe(false);
  });
});

describe("summariseOpeningsRun", () => {
  it("prints every count the workflow's job summary reads, by name", () => {
    const summary = summariseOpeningsRun({
      taken: 2,
      noLink: 1,
      robotsRefused: 0,
      boardGone: 0,
      boardsRead: 1,
      boardsFailed: 0,
      postingsOpen: 3,
      postingsClosed: 1,
      internshipsOpen: 1,
      rejections: [
        { company: "Acme", field: "url", reason: "must be a URL", raw: null },
      ],
      failures: ["Cog: https://cog.example/ answered 500"],
    });

    for (const needle of [
      "no_link: 1",
      "robots_refused: 0",
      "board_gone: 0",
      "boards_read: 1",
      "postings_open: 3",
      "postings_closed: 1",
      "internships_open: 1",
      "rejected Acme: url must be a URL",
      "failed: Cog: https://cog.example/ answered 500",
    ]) {
      expect(summary).toContain(needle);
    }
  });
});
