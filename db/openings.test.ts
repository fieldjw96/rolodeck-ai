// @vitest-environment node
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { JobPostingInput } from "./opening-input";
import {
  recordBoardCheck,
  recordBoardsSought,
  selectOpeningsCandidates,
  type BoardCheck,
} from "./openings";
import type { ProfileProvenance } from "./provenance";
import { jobBoards, jobPostings, profiles } from "./schema";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";

/**
 * Open roles' reads and writes, run as the ingest role against real Postgres, so the column
 * grants migration 0021 makes, both check constraints and the RLS policies are all exercised
 * rather than described. See docs/adr/0029.
 */

const JACK = "11111111-1111-1111-1111-111111111111";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(Date.UTC(2026, 10, 30, 12));
const LATER = new Date(NOW.getTime() + DAY);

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

/** Arranged as the superuser, which bypasses RLS: a test's fixtures are not under test. */
async function profile({
  name,
  source = "ycombinator",
  website = `https://${name.toLowerCase()}.example`,
  boardSoughtAt,
  createdAt = new Date(NOW.getTime() - 100 * DAY),
}: {
  name: string;
  source?: string;
  website?: string | null;
  boardSoughtAt?: Date;
  createdAt?: Date;
}): Promise<string> {
  await scratch.reset();
  const [row] = await scratch.db
    .insert(profiles)
    .values({
      source,
      name,
      description: `${name}, for the Open roles tests.`,
      sector: "developer-tools",
      stage: "seed",
      website,
      boardSoughtAt: boardSoughtAt ?? null,
      createdAt,
      provenance: {
        ...PROVENANCE,
        website: website === null ? null : "scraped",
      },
    })
    .returning({ id: profiles.id });

  return row!.id;
}

const role = (
  title: string,
  overrides: Partial<JobPostingInput> = {},
): JobPostingInput => ({
  provider: "lever",
  externalId: title.toLowerCase().replace(/\s+/g, "-"),
  title,
  location: "San Francisco, CA",
  employmentType: "full-time",
  isInternship: /intern/i.test(title),
  isBayArea: true,
  url: `https://jobs.lever.co/acme/${title.toLowerCase().replace(/\s+/g, "-")}`,
  postedAt: new Date(Date.UTC(2026, 9, 1)),
  ...overrides,
});

const check = (
  profileId: string,
  postings: JobPostingInput[],
  overrides: Partial<BoardCheck> = {},
): BoardCheck => ({
  profileId,
  provider: "lever",
  board: "acme",
  boardUrl: "https://acme.example/careers",
  status: "ok",
  postings,
  ...overrides,
});

async function postingsOf(profileId: string) {
  await scratch.reset();
  return scratch.db
    .select()
    .from(jobPostings)
    .where(eq(jobPostings.profileId, profileId))
    .orderBy(asc(jobPostings.externalId));
}

async function boardOf(profileId: string) {
  await scratch.reset();
  const [row] = await scratch.db
    .select()
    .from(jobBoards)
    .where(eq(jobBoards.profileId, profileId));
  return row;
}

beforeAll(async () => {
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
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

describe("selectOpeningsCandidates", () => {
  it("takes Profiles with a website, never-checked first, then oldest check", async () => {
    const checkedYesterday = await profile({ name: "Recent" });
    const checkedLastWeek = await profile({ name: "Stale" });
    const soughtLongAgo = await profile({
      name: "Linked nothing",
      boardSoughtAt: new Date(NOW.getTime() - 30 * DAY),
    });
    const never = await profile({ name: "Never" });
    await profile({ name: "Siteless", website: null });

    await scratch.reset();
    await scratch.db.insert(jobBoards).values([
      {
        profileId: checkedYesterday,
        provider: "lever",
        board: "recent",
        boardUrl: "https://recent.example/careers",
        checkedAt: new Date(NOW.getTime() - DAY),
        status: "ok",
      },
      {
        profileId: checkedLastWeek,
        provider: "ashby",
        board: "stale",
        boardUrl: "https://stale.example/careers",
        checkedAt: new Date(NOW.getTime() - 7 * DAY),
        status: "ok",
      },
    ]);

    await scratch.as("rolodeck_ingest");
    const candidates = await selectOpeningsCandidates(scratch.db, {
      limit: 10,
    });

    expect(candidates.map((candidate) => candidate.profileId)).toEqual([
      never,
      soughtLongAgo,
      checkedLastWeek,
      checkedYesterday,
    ]);
    // A stored board comes with the candidate, so a check can reuse it without reading the site.
    expect(candidates.at(-1)?.board).toEqual({
      provider: "lever",
      board: "recent",
      boardUrl: "https://recent.example/careers",
      status: "ok",
    });
    expect(candidates[0]?.board).toBeNull();
  });

  it("does not take a Profile from a Retired Source", async () => {
    await profile({ name: "Retired", source: "show-hn" });
    const live = await profile({ name: "Live" });

    await scratch.as("rolodeck_ingest");

    expect(
      (await selectOpeningsCandidates(scratch.db, { limit: 10 })).map(
        (candidate) => candidate.profileId,
      ),
    ).toEqual([live]);
  });

  it("takes at most `limit`", async () => {
    await profile({ name: "One" });
    await profile({ name: "Two" });

    await scratch.as("rolodeck_ingest");

    expect(
      await selectOpeningsCandidates(scratch.db, { limit: 1 }),
    ).toHaveLength(1);
  });
});

describe("recordBoardCheck", () => {
  it("stores every listed posting and the board's own row", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    const written = await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer"), role("Summer Intern")]),
      at: NOW,
    });

    expect(written).toEqual({ open: 2, closed: 0, internships: 1 });

    const stored = await postingsOf(acme);
    expect(
      stored.map((one) => [one.title, one.isInternship, one.closedAt]),
    ).toEqual([
      ["Backend Engineer", false, null],
      ["Summer Intern", true, null],
    ]);
    expect(stored[0]?.firstSeenAt).toEqual(NOW);

    expect(await boardOf(acme)).toMatchObject({
      provider: "lever",
      board: "acme",
      boardUrl: "https://acme.example/careers",
      checkedAt: NOW,
      status: "ok",
    });
  });

  it("re-writes a posting it has already seen rather than storing it twice", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer")]),
      at: NOW,
    });
    const again = await recordBoardCheck(scratch.db, {
      check: check(acme, [
        role("Backend Engineer", {
          title: "Backend Engineer",
          location: "Remote",
          isBayArea: false,
        }),
      ]),
      at: LATER,
    });

    expect(again).toEqual({ open: 1, closed: 0, internships: 0 });

    const stored = await postingsOf(acme);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ location: "Remote", isBayArea: false });
    // The date it was first read is not something a later run rewrites, and ingest holds no
    // grant on the column to do it with.
    expect(stored[0]?.firstSeenAt).toEqual(NOW);
    expect(await boardOf(acme)).toMatchObject({ checkedAt: LATER });
  });

  it("closes a posting the board no longer lists, without deleting it", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer"), role("Summer Intern")]),
      at: NOW,
    });
    const second = await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer")]),
      at: LATER,
    });

    expect(second).toEqual({ open: 1, closed: 1, internships: 0 });

    const stored = await postingsOf(acme);
    expect(stored.map((one) => [one.title, one.closedAt])).toEqual([
      ["Backend Engineer", null],
      ["Summer Intern", LATER],
    ]);
  });

  it("clears closed_at when a board lists a posting again", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Summer Intern")]),
      at: NOW,
    });
    await recordBoardCheck(scratch.db, { check: check(acme, []), at: LATER });

    expect((await postingsOf(acme))[0]?.closedAt).toEqual(LATER);

    await scratch.as("rolodeck_ingest");
    const reopened = await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Summer Intern")]),
      at: new Date(LATER.getTime() + DAY),
    });

    expect(reopened).toEqual({ open: 1, closed: 0, internships: 1 });

    const stored = await postingsOf(acme);
    // The same row, re-opened: a role pulled and re-posted is not a second posting.
    expect(stored).toHaveLength(1);
    expect(stored[0]?.closedAt).toBeNull();
  });

  it("marks a board that answered 404 gone and closes all of its postings", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer"), role("Summer Intern")]),
      at: NOW,
    });
    const gone = await recordBoardCheck(scratch.db, {
      check: check(acme, [], { status: "gone" }),
      at: LATER,
    });

    expect(gone).toEqual({ open: 0, closed: 2, internships: 0 });
    expect(await boardOf(acme)).toMatchObject({
      status: "gone",
      checkedAt: LATER,
    });
    expect((await postingsOf(acme)).every((one) => one.closedAt !== null)).toBe(
      true,
    );
  });

  it("closes a posting from the provider a company has moved away from", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer")]),
      at: NOW,
    });
    const moved = await recordBoardCheck(scratch.db, {
      check: check(
        acme,
        [
          role("Backend Engineer", {
            provider: "ashby",
            externalId: "https://jobs.ashbyhq.com/acme/backend",
            url: "https://jobs.ashbyhq.com/acme/backend",
          }),
        ],
        { provider: "ashby", board: "acme" },
      ),
      at: LATER,
    });

    expect(moved).toEqual({ open: 1, closed: 1, internships: 0 });
    expect(
      (await postingsOf(acme))
        .map((one) => [one.provider, one.closedAt])
        // Ordered by external id: the Ashby URL sorts before the Lever slug.
        .sort(),
    ).toEqual([
      ["ashby", null],
      ["lever", LATER],
    ]);
    // One board per Company Profile: the row moved rather than a second one appearing.
    expect(await boardOf(acme)).toMatchObject({
      provider: "ashby",
      board: "acme",
    });
  });

  it("leaves a board the same company's own site never linked alone", async () => {
    // One check writes one Company Profile's rows and no other's.
    const acme = await profile({ name: "Acme" });
    const other = await profile({ name: "Other" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(other, [
        role("Backend Engineer", {
          externalId: "other-backend",
          url: "https://jobs.lever.co/other/backend",
        }),
      ]),
      at: NOW,
      // `other` has its own board row, so the two checks cannot collide.
    });
    await recordBoardCheck(scratch.db, {
      check: check(acme, []),
      at: LATER,
    });

    expect((await postingsOf(other))[0]?.closedAt).toBeNull();
  });
});

describe("recordBoardsSought", () => {
  it("records that a site was read, which is what advances the queue", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    expect(
      await recordBoardsSought(scratch.db, { profileIds: [acme], at: NOW }),
    ).toEqual({ marked: 1 });

    await scratch.reset();
    const [row] = await scratch.db
      .select({ boardSoughtAt: profiles.boardSoughtAt })
      .from(profiles)
      .where(eq(profiles.id, acme));

    expect(row?.boardSoughtAt).toEqual(NOW);

    // And a Profile that has been looked at is no longer first in the queue.
    const never = await profile({ name: "Never" });
    await scratch.as("rolodeck_ingest");
    expect(
      (await selectOpeningsCandidates(scratch.db, { limit: 10 })).map(
        (candidate) => candidate.profileId,
      ),
    ).toEqual([never, acme]);
  });

  it("writes nothing, and asks Postgres nothing, for an empty run", async () => {
    await scratch.as("rolodeck_ingest");

    expect(
      await recordBoardsSought(scratch.db, { profileIds: [], at: NOW }),
    ).toEqual({ marked: 0 });
  });
});

describe("what Postgres itself refuses", () => {
  it("refuses a signed-in User's insert into job_boards", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("authenticated", JACK);

    await expect(
      scratch.client.query(
        "insert into job_boards (profile_id, provider, board, board_url, checked_at, status) values ($1, 'lever', 'acme', 'https://acme.example/careers', now(), 'ok')",
        [acme],
      ),
      // A grant is not what stops this: Supabase grants `authenticated` table privileges, and
      // the shim does too, so RLS is what has to refuse it. See `db/testing/supabase-shim.sql`.
    ).rejects.toThrow(/row-level security/i);
  });

  it("refuses a signed-in User's insert into job_postings", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("authenticated", JACK);

    await expect(
      scratch.client.query(
        "insert into job_postings (profile_id, provider, external_id, title, employment_type, is_internship, is_bay_area, url) values ($1, 'lever', 'one', 'A role they did not post', 'full-time', false, false, 'https://jobs.lever.co/acme/one')",
        [acme],
      ),
    ).rejects.toThrow(/row-level security/i);
  });

  it("lets a signed-in User read Open roles, which are Catalogue", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer")]),
      at: NOW,
    });

    await scratch.as("authenticated", JACK);

    expect(
      (await scratch.client.query("select title from job_postings")).rows,
    ).toEqual([{ title: "Backend Engineer" }]);
    expect(
      (await scratch.client.query("select board from job_boards")).rows,
    ).toEqual([{ board: "acme" }]);
  });

  it("refuses a provider, status or employment type outside its own list", async () => {
    const acme = await profile({ name: "Acme" });
    await scratch.reset();

    await expect(
      scratch.client.query(
        "insert into job_boards (profile_id, provider, board, board_url, checked_at, status) values ($1, 'workable', 'acme', 'https://acme.example/careers', now(), 'ok')",
        [acme],
      ),
    ).rejects.toThrow(/job_boards_provider_is_known/);

    await expect(
      scratch.client.query(
        "insert into job_boards (profile_id, provider, board, board_url, checked_at, status) values ($1, 'lever', 'acme', 'https://acme.example/careers', now(), 'maybe')",
        [acme],
      ),
    ).rejects.toThrow(/job_boards_status_is_known/);

    await expect(
      scratch.client.query(
        "insert into job_postings (profile_id, provider, external_id, title, employment_type, is_internship, is_bay_area, url) values ($1, 'lever', 'one', 'A role', 'apprenticeship', false, false, 'https://jobs.lever.co/acme/one')",
        [acme],
      ),
    ).rejects.toThrow(/job_postings_employment_type_is_known/);
  });

  it("refuses a posting whose URL is not http(s), whoever writes it", async () => {
    const acme = await profile({ name: "Acme" });
    await scratch.reset();

    await expect(
      scratch.client.query(
        "insert into job_postings (profile_id, provider, external_id, title, employment_type, is_internship, is_bay_area, url) values ($1, 'lever', 'one', 'A role', 'full-time', false, false, 'javascript:alert(1)')",
        [acme],
      ),
    ).rejects.toThrow(/job_postings_url_is_http/);
  });

  it("keeps one posting per provider and external id, however many Profiles claim it", async () => {
    const acme = await profile({ name: "Acme" });
    const other = await profile({ name: "Other" });
    await scratch.reset();

    const insert = (profileId: string) =>
      scratch.client.query(
        "insert into job_postings (profile_id, provider, external_id, title, employment_type, is_internship, is_bay_area, url) values ($1, 'lever', 'shared', 'A role', 'full-time', false, false, 'https://jobs.lever.co/acme/shared')",
        [profileId],
      );

    await insert(acme);
    await expect(insert(other)).rejects.toThrow(
      /job_postings_provider_external_id_idx/,
    );
  });

  it("takes a Company Profile's Open roles with it when the Profile goes", async () => {
    const acme = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    await recordBoardCheck(scratch.db, {
      check: check(acme, [role("Backend Engineer")]),
      at: NOW,
    });

    await scratch.reset();
    await scratch.db.delete(profiles).where(eq(profiles.id, acme));

    expect(await scratch.db.select().from(jobPostings)).toEqual([]);
    expect(await scratch.db.select().from(jobBoards)).toEqual([]);
  });
});
