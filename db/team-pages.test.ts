// @vitest-environment node
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { persistProfiles } from "./ingest";
import type { ProfileProvenance } from "./provenance";
import { profiles, swipes } from "./schema";
import {
  recordTeamPageResults,
  selectTeamPageCandidates,
  TEAM_PAGE_RETRY_AFTER_DAYS,
  TEAM_PAGE_UNANSWERED_RUN_LIMIT,
} from "./team-pages";
import { assignCompanyIds } from "./company-identity";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";

/**
 * The team-page enrichment's reads and writes, run as the ingest role against real Postgres, so
 * the column grant in migration 0011 and the provenance check constraint are both exercised.
 * See docs/adr/0016.
 */

const JACK = "11111111-1111-1111-1111-111111111111";
const SOMEONE_ELSE = "22222222-2222-2222-2222-222222222222";
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(Date.UTC(2026, 8, 18, 12));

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

type Arranged = {
  name: string;
  source?: string;
  website?: string | null;
  founders?: { name: string }[];
  soughtAt?: Date;
  createdAt?: Date;
};

/** Arranged as the superuser, which bypasses RLS: a test's fixtures are not under test. */
async function profile({
  name,
  source = "angelpad",
  website = `https://${name.toLowerCase()}.dev`,
  founders,
  soughtAt,
  createdAt = new Date(NOW.getTime() - 100 * DAY),
}: Arranged): Promise<string> {
  await scratch.reset();
  const [row] = await scratch.db
    .insert(profiles)
    .values({
      source,
      name,
      description: `${name}, for the team-page tests.`,
      sector: "developer-tools",
      stage: "seed",
      website,
      founders: founders ?? null,
      foundersSoughtAt: soughtAt ?? null,
      createdAt,
      provenance: {
        ...PROVENANCE,
        website: website === null ? null : "scraped",
        founders: founders === undefined ? null : "scraped",
      },
    })
    .returning({ id: profiles.id });
  return row!.id;
}

async function read(id: string) {
  await scratch.reset();
  const [row] = await scratch.db
    .select()
    .from(profiles)
    .where(eq(profiles.id, id));
  return row!;
}

beforeAll(async () => {
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
  await scratch.createUser(SOMEONE_ELSE);
});

afterAll(async () => {
  await scratch.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(profiles);
});

describe("selectTeamPageCandidates", () => {
  it("takes Profiles with a website and no founders, never-read first, then oldest attempt", async () => {
    const recent = await profile({
      name: "Recent",
      soughtAt: new Date(NOW.getTime() - 40 * DAY),
    });
    const oldest = await profile({
      name: "Oldest",
      soughtAt: new Date(NOW.getTime() - 90 * DAY),
    });
    const never = await profile({ name: "Never" });
    await profile({ name: "Stated", founders: [{ name: "Ada Lovelace" }] });
    await profile({ name: "Siteless", website: null });

    await scratch.as("rolodeck_ingest");
    const candidates = await selectTeamPageCandidates(scratch.db, {
      limit: 10,
      now: NOW,
    });

    expect(candidates.map((candidate) => candidate.profileId)).toEqual([
      never,
      oldest,
      recent,
    ]);
  });

  it(`leaves a site read within ${TEAM_PAGE_RETRY_AFTER_DAYS} days alone, and stops at the bound`, async () => {
    await profile({
      name: "Yesterday",
      soughtAt: new Date(NOW.getTime() - DAY),
    });
    await profile({ name: "A" });
    await profile({ name: "B" });

    await scratch.as("rolodeck_ingest");
    const candidates = await selectTeamPageCandidates(scratch.db, {
      limit: 1,
      now: NOW,
    });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.name).not.toBe("Yesterday");
  });

  it("skips a Profile whose Sibling already states founders, and still takes a lone one", async () => {
    const hasSiblingWithFounders = await profile({
      name: "Sprocket",
      source: "south-park-commons",
    });
    await profile({
      name: "Sprocket",
      source: "ycombinator",
      founders: [{ name: "Ada Lovelace" }],
    });
    const lone = await profile({ name: "Lone" });
    // The two Sprocket rows share a website host, so the identity rules make them Siblings —
    // which is what the `notExists` clause reads now. See docs/adr/0028.
    await assignCompanyIds(scratch.db);

    await scratch.as("rolodeck_ingest");
    const candidates = await selectTeamPageCandidates(scratch.db, {
      limit: 10,
      now: NOW,
    });

    expect(candidates.map((candidate) => candidate.profileId)).toEqual([lone]);
    expect(candidates.map((candidate) => candidate.profileId)).not.toContain(
      hasSiblingWithFounders,
    );
  });

  /**
   * docs/adr/0025: a model reads each candidate's site, so a row the Deck will never deal would
   * cost money for a card nobody sees. The second half is what says the exclusion is about the
   * Source and nothing else — the identical row under a live slug is still a candidate.
   */
  it.each(["show-hn", "sec-form-d"])(
    "does not read a site for a %s Profile, though the same row under a live Source is read",
    async (retired) => {
      // One company, two Sources, so the two rows differ in nothing but their Source.
      const retiredRow = await profile({ name: "Sprocket", source: retired });
      const liveRow = await profile({
        name: "Sprocket",
        source: "south-park-commons",
      });

      await scratch.as("rolodeck_ingest");
      const candidates = await selectTeamPageCandidates(scratch.db, {
        limit: 10,
        now: NOW,
      });

      expect(candidates.map((candidate) => candidate.profileId)).toEqual([
        liveRow,
      ]);
      expect(candidates.map((candidate) => candidate.profileId)).not.toContain(
        retiredRow,
      );
    },
  );
});

describe("recordTeamPageResults", () => {
  it("writes founders attributed enriched, and records the attempt, as the ingest role", async () => {
    const id = await profile({ name: "Acme" });

    await scratch.as("rolodeck_ingest");
    const { updated } = await recordTeamPageResults(scratch.db, {
      results: [
        {
          profileId: id,
          outcome: "answered",
          founders: [{ name: "Joachim Lohse", role: "CEO & Founder" }],
        },
      ],
      at: NOW,
    });

    const row = await read(id);
    expect(updated).toBe(1);
    expect(row.founders).toEqual([
      { name: "Joachim Lohse", role: "CEO & Founder" },
    ]);
    expect(row.provenance.founders).toBe("enriched");
    expect(row.provenance.name).toBe("scraped");
    expect(row.foundersSoughtAt).toEqual(NOW);
  });

  it("records an attempt that found nobody, so 'looked' differs from 'never looked'", async () => {
    const looked = await profile({ name: "Looked" });
    const never = await profile({ name: "Never" });

    await scratch.as("rolodeck_ingest");
    const { updated } = await recordTeamPageResults(scratch.db, {
      results: [{ profileId: looked, outcome: "answered", founders: null }],
      at: NOW,
    });

    expect(updated).toBe(0);
    expect(await read(looked)).toMatchObject({
      founders: null,
      foundersSoughtAt: NOW,
    });
    expect(await read(never)).toMatchObject({
      founders: null,
      foundersSoughtAt: null,
    });
  });

  it("never touches a Profile that already states founders, whatever the page said", async () => {
    const id = await profile({
      name: "Stated",
      founders: [{ name: "Ada Lovelace" }],
    });

    await scratch.as("rolodeck_ingest");
    const { updated } = await recordTeamPageResults(scratch.db, {
      results: [
        {
          profileId: id,
          outcome: "answered",
          founders: [{ name: "Someone Else" }],
        },
      ],
      at: NOW,
    });

    const row = await read(id);
    expect(updated).toBe(0);
    expect(row.founders).toEqual([{ name: "Ada Lovelace" }]);
    expect(row.provenance.founders).toBe("scraped");
    expect(row.foundersSoughtAt).toBeNull();
  });

  it("fills a Company Profile whoever Kept it, because nobody owns one", async () => {
    const id = await profile({ name: "Shared" });
    await scratch.db
      .insert(swipes)
      .values({ userId: SOMEONE_ELSE, profileId: id, decision: "keep" });

    await scratch.as("rolodeck_ingest");
    const { updated } = await recordTeamPageResults(scratch.db, {
      results: [
        {
          profileId: id,
          outcome: "answered",
          founders: [{ name: "Joachim Lohse" }],
        },
      ],
      at: NOW,
    });

    expect(updated).toBe(1);
    expect(await read(id)).toMatchObject({
      founders: [{ name: "Joachim Lohse" }],
      foundersSoughtAt: NOW,
    });
  });
});

describe("recordTeamPageResults with an unanswered outcome", () => {
  it(`sets founders_sought_at on the ${TEAM_PAGE_UNANSWERED_RUN_LIMIT}rd consecutive unanswered run`, async () => {
    const id = await profile({ name: "Quiet" });

    await scratch.as("rolodeck_ingest");
    for (let run = 1; run < TEAM_PAGE_UNANSWERED_RUN_LIMIT; run += 1) {
      await recordTeamPageResults(scratch.db, {
        results: [{ profileId: id, outcome: "unanswered" }],
        at: new Date(NOW.getTime() + run * DAY),
      });
      expect(await read(id)).toMatchObject({
        foundersSoughtAt: null,
        foundersUnansweredRuns: run,
      });
    }

    const last = new Date(NOW.getTime() + TEAM_PAGE_UNANSWERED_RUN_LIMIT * DAY);
    await recordTeamPageResults(scratch.db, {
      results: [{ profileId: id, outcome: "unanswered" }],
      at: last,
    });

    expect(await read(id)).toMatchObject({
      foundersSoughtAt: last,
      foundersUnansweredRuns: 0,
      founders: null,
    });
  });

  it("resets the streak to 0 once a run gets any answer", async () => {
    const id = await profile({ name: "AnsweredSecond" });

    await scratch.as("rolodeck_ingest");
    await recordTeamPageResults(scratch.db, {
      results: [{ profileId: id, outcome: "unanswered" }],
      at: new Date(NOW.getTime() + DAY),
    });
    expect(await read(id)).toMatchObject({
      foundersSoughtAt: null,
      foundersUnansweredRuns: 1,
    });

    const answered = new Date(NOW.getTime() + 2 * DAY);
    await recordTeamPageResults(scratch.db, {
      results: [{ profileId: id, outcome: "answered", founders: null }],
      at: answered,
    });

    expect(await read(id)).toMatchObject({
      foundersSoughtAt: answered,
      foundersUnansweredRuns: 0,
    });
  });

  it(`still leaves a Profile inside the ${TEAM_PAGE_RETRY_AFTER_DAYS}-day backoff unselected after reaching the limit`, async () => {
    const id = await profile({ name: "BackedOff" });

    await scratch.as("rolodeck_ingest");
    for (let run = 1; run <= TEAM_PAGE_UNANSWERED_RUN_LIMIT; run += 1) {
      await recordTeamPageResults(scratch.db, {
        results: [{ profileId: id, outcome: "unanswered" }],
        at: new Date(NOW.getTime() + run * DAY),
      });
    }

    const candidates = await selectTeamPageCandidates(scratch.db, {
      limit: 10,
      now: new Date(NOW.getTime() + TEAM_PAGE_UNANSWERED_RUN_LIMIT * DAY),
    });

    expect(candidates.map((candidate) => candidate.profileId)).not.toContain(
      id,
    );
  });
});

describe("a Source re-ingesting a Profile the enrichment filled", () => {
  const candidate = (founders?: { name: string }[]) => ({
    input: {
      name: "Acme",
      description: "Acme, for the team-page tests.",
      sector: "developer-tools" as const,
      stage: "seed" as const,
      website: "https://acme.dev",
      ...(founders === undefined ? {} : { founders }),
    },
    provenance: {
      ...PROVENANCE,
      founders: founders === undefined ? null : ("scraped" as const),
    },
  });

  it("keeps the enriched founders when the Source still states none", async () => {
    const id = await profile({ name: "Acme", website: "https://acme.dev" });
    await scratch.as("rolodeck_ingest");
    await recordTeamPageResults(scratch.db, {
      results: [
        {
          profileId: id,
          outcome: "answered",
          founders: [{ name: "Joachim Lohse" }],
        },
      ],
      at: NOW,
    });

    await persistProfiles(scratch.db, {
      source: "angelpad",
      candidates: [candidate()],
    });

    const row = await read(id);
    expect(row.founders).toEqual([{ name: "Joachim Lohse" }]);
    expect(row.provenance.founders).toBe("enriched");
  });

  it("replaces them when the Source states a team of its own", async () => {
    const id = await profile({ name: "Acme", website: "https://acme.dev" });
    await scratch.as("rolodeck_ingest");
    await recordTeamPageResults(scratch.db, {
      results: [
        {
          profileId: id,
          outcome: "answered",
          founders: [{ name: "Joachim Lohse" }],
        },
      ],
      at: NOW,
    });

    await persistProfiles(scratch.db, {
      source: "angelpad",
      candidates: [candidate([{ name: "Ada Lovelace" }])],
    });

    const row = await read(id);
    expect(row.founders).toEqual([{ name: "Ada Lovelace" }]);
    expect(row.provenance.founders).toBe("scraped");
  });
});
