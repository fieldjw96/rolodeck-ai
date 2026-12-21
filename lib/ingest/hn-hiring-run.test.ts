// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { asc } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ProfileProvenance } from "../../db/provenance";
import { jobBoards, jobPostings, profiles } from "../../db/schema";
import { createScratchDb, type ScratchDb } from "../../db/testing/scratch-db";
import { threadItemsUrl, WHO_IS_HIRING_SEARCH_URL } from "./hn-hiring";
import type { HnHiringClient } from "./hn-hiring-fetch";
import { readHnHiring, summariseHnHiringRun } from "./hn-hiring-run";

/**
 * The Hacker News "Who is hiring?" run, end to end against a scratch Postgres with the client
 * stubbed by the two committed captures: which URLs it asks for, what it writes, and what it
 * refuses to write. See docs/adr/0037.
 *
 * The rule that matters most here is about a row *not* written: a posting that matches no
 * Company Profile creates none, so a thread of 215 postings against a Catalogue of three
 * companies writes at most three Open roles and not one `profiles` row.
 */

const NOW = new Date(Date.UTC(2026, 11, 2, 9, 20));
const DECEMBER_THREAD_ID = 50716606;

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

const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../../db/fixtures/${name}`, import.meta.url)),
      "utf8",
    ),
  ) as unknown;

const SEARCH = fixture("hn-who-is-hiring-search.json");
const THREAD = fixture("hn-who-is-hiring-december-2026.json");

/** A client answering from the captures, recording what it was asked for. */
function clientOf(
  bodies: Record<string, unknown> = {},
): HnHiringClient & { asked: string[] } {
  const answers: Record<string, unknown> = {
    [WHO_IS_HIRING_SEARCH_URL]: SEARCH,
    [threadItemsUrl(DECEMBER_THREAD_ID)]: THREAD,
    ...bodies,
  };

  const asked: string[] = [];

  return {
    asked,
    get: (url) => {
      asked.push(url);
      const body = answers[url];

      if (body === undefined) {
        throw new Error(`the test's client was asked for ${url}`);
      }

      return Promise.resolve(body);
    },
  };
}

let scratch: ScratchDb;

async function profile(name: string, website: string | null): Promise<string> {
  await scratch.reset();
  const [row] = await scratch.db
    .insert(profiles)
    .values({
      source: "ycombinator",
      name,
      description: `${name}, for the HN hiring run tests.`,
      sector: "developer-tools",
      stage: "seed",
      website,
      provenance: {
        ...PROVENANCE,
        website: website === null ? null : "scraped",
      },
    })
    .returning({ id: profiles.id });

  return row!.id;
}

const stored = async () =>
  scratch.db
    .select({
      profileId: jobPostings.profileId,
      externalId: jobPostings.externalId,
      title: jobPostings.title,
      url: jobPostings.url,
      closedAt: jobPostings.closedAt,
    })
    .from(jobPostings)
    .orderBy(asc(jobPostings.externalId));

beforeAll(async () => {
  scratch = await createScratchDb();
});

afterAll(async () => {
  await scratch.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(jobPostings);
  await scratch.db.delete(jobBoards);
  await scratch.db.delete(profiles);
});

describe("one run", () => {
  it("makes exactly two requests: the search, then the thread it chose", async () => {
    const client = clientOf();
    await scratch.as("rolodeck_ingest");

    await readHnHiring(scratch.db, { client, now: NOW });

    expect(client.asked).toEqual([
      WHO_IS_HIRING_SEARCH_URL,
      threadItemsUrl(DECEMBER_THREAD_ID),
    ]);
  });

  it("stores a posting whose company name is already in the Catalogue", async () => {
    // Affitor's posting: "Affitor | Software Engineer Intern | San Francisco Bay Area | …"
    const affitor = await profile("Affitor", null);
    await scratch.as("rolodeck_ingest");

    const report = await readHnHiring(scratch.db, {
      client: clientOf(),
      now: NOW,
    });

    expect(report.thread.id).toBe(DECEMBER_THREAD_ID);
    expect(report.postingsRead).toBe(215);
    expect(report.postingsAttached).toBe(1);
    expect(report.postingsOpen).toBe(1);
    expect(report.internshipsOpen).toBe(1);

    await scratch.reset();
    expect(await stored()).toEqual([
      {
        profileId: affitor,
        externalId: "50716810",
        title: "Software Engineer Intern",
        url: "https://news.ycombinator.com/item?id=50716810",
        closedAt: null,
      },
    ]);
  });

  it("stores a posting matched by the website its links state", async () => {
    // Shepherd's posting links shepherdinsurance.com, which its name alone does not say.
    const shepherd = await profile(
      "Shepherd Insurance Technologies",
      "https://www.shepherdinsurance.com",
    );
    await scratch.as("rolodeck_ingest");

    const report = await readHnHiring(scratch.db, {
      client: clientOf(),
      now: NOW,
    });

    expect(report.attachedByWebsite).toBe(1);

    await scratch.reset();
    expect(
      (await stored()).map((row) => [row.profileId, row.externalId]),
    ).toEqual([[shepherd, "50716634"]]);
  });

  it("counts a name match whose website disagrees, and stores nothing for it", async () => {
    // The posting links shepherdinsurance.com; this Shepherd lives somewhere else entirely.
    await profile("Shepherd", "https://shepherd.example");
    await scratch.as("rolodeck_ingest");

    const report = await readHnHiring(scratch.db, {
      client: clientOf(),
      now: NOW,
    });

    expect(report.websiteMismatches).toBe(1);
    expect(report.postingsAttached).toBe(0);

    await scratch.reset();
    expect(await stored()).toEqual([]);
  });

  it("creates no Company Profile, and counts everything it could not place", async () => {
    await scratch.as("rolodeck_ingest");

    const report = await readHnHiring(scratch.db, {
      client: clientOf(),
      now: NOW,
    });

    expect(report.postingsAttached).toBe(0);
    expect(report.postingsUnmatched).toBe(report.postingsRead);

    await scratch.reset();
    expect(await scratch.db.select().from(profiles)).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it("writes no job_boards row for this Source", async () => {
    await profile("Affitor", null);
    await scratch.as("rolodeck_ingest");

    await readHnHiring(scratch.db, { client: clientOf(), now: NOW });

    await scratch.reset();
    expect(await scratch.db.select().from(jobBoards)).toEqual([]);
  });

  it("adds no row when the same thread is read twice", async () => {
    await profile("Affitor", null);
    await scratch.as("rolodeck_ingest");

    await readHnHiring(scratch.db, { client: clientOf(), now: NOW });
    const again = await readHnHiring(scratch.db, {
      client: clientOf(),
      now: new Date(NOW.getTime() + 86_400_000),
    });

    expect(again.postingsClosed).toBe(0);

    await scratch.reset();
    expect(await stored()).toHaveLength(1);
  });

  it("reports the rejections the thread's own comments produced", async () => {
    await scratch.as("rolodeck_ingest");

    const report = await readHnHiring(scratch.db, {
      client: clientOf(),
      now: NOW,
    });

    expect(report.rejections).toHaveLength(19);
    expect(summariseHnHiringRun(report)).toContain("rejected comment");
  });
});

describe("a run that cannot read its Source", () => {
  it("fails naming the query when the search lists no thread", async () => {
    await scratch.as("rolodeck_ingest");

    await expect(
      readHnHiring(scratch.db, {
        client: clientOf({ [WHO_IS_HIRING_SEARCH_URL]: { hits: [] } }),
        now: NOW,
      }),
    ).rejects.toThrow(WHO_IS_HIRING_SEARCH_URL);
  });

  it("fails when the thread's response has changed shape", async () => {
    await scratch.as("rolodeck_ingest");

    await expect(
      readHnHiring(scratch.db, {
        client: clientOf({
          [threadItemsUrl(DECEMBER_THREAD_ID)]: { id: 1, comments: [] },
        }),
        now: NOW,
      }),
    ).rejects.toThrow(/children/);
  });

  it("fails when the thread yields no postings at all", async () => {
    await scratch.as("rolodeck_ingest");

    await expect(
      readHnHiring(scratch.db, {
        client: clientOf({
          [threadItemsUrl(DECEMBER_THREAD_ID)]: {
            id: DECEMBER_THREAD_ID,
            children: [],
          },
        }),
        now: NOW,
      }),
    ).rejects.toThrow(/no postings at all/);
  });
});

describe("the job summary", () => {
  it("prints read, attached, mismatched, unmatched and the rejections by name", async () => {
    await profile("Affitor", null);
    await scratch.as("rolodeck_ingest");

    const summary = summariseHnHiringRun(
      await readHnHiring(scratch.db, { client: clientOf(), now: NOW }),
    );

    expect(summary).toContain("postings_read: 215");
    expect(summary).toContain("postings_attached: 1");
    expect(summary).toContain("website_mismatches:");
    expect(summary).toContain("postings_matching_nothing:");
    expect(summary).toContain("postings_open: 1");
    expect(summary).toContain("postings_closed: 0");
    expect(summary).toContain("internships_open: 1");
    expect(summary).toContain("Ask HN: Who is hiring? (December 2026)");
  });
});
