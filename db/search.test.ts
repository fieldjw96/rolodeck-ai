// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { recordSwipe } from "./deck";
import { asUser } from "./rls";
import { jobPostings, profiles, swipes, userProfiles } from "./schema";
import {
  decodeSearchCursor,
  encodeSearchCursor,
  searchProfiles,
  type SearchCursor,
} from "./search";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";
import { seedProfiles, seedSiblings } from "./testing/seed-profiles";

const JACK = "11111111-1111-1111-1111-111111111111";
const NO_SUCH_PROFILE = "33333333-3333-3333-3333-333333333333";

let scratch: ScratchDb;

const search = (overrides: {
  sectors?: string[];
  stages?: string[];
  limit?: number;
  cursor?: SearchCursor;
}) =>
  asUser(scratch.db, JACK, (tx) =>
    searchProfiles(tx, {
      userId: JACK,
      sectors: overrides.sectors ?? [],
      stages: overrides.stages ?? [],
      limit: overrides.limit ?? 20,
      cursor: overrides.cursor,
    }),
  );

const names = (page: { profiles: { name: string }[] }) =>
  page.profiles.map((profile) => profile.name);

/** One open posting on `profileId`'s board, for the hiring-badge tests — the same fixture
 * `db/deck.test.ts`'s own `addOpenPosting` writes. */
async function addOpenPosting(
  profileId: string,
  title: string,
  overrides: Partial<{ isInternship: boolean; isBayArea: boolean }> = {},
) {
  await scratch.db.insert(jobPostings).values({
    profileId,
    provider: "lever",
    externalId: `${profileId}-${title.toLowerCase().replace(/\s+/g, "-")}`,
    title,
    location: "San Francisco, CA",
    employmentType: overrides.isInternship ? "internship" : "full-time",
    isInternship: overrides.isInternship ?? false,
    isBayArea: overrides.isBayArea ?? true,
    url: "https://jobs.lever.co/acme/role",
    postedAt: null,
  });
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
  await scratch.db.delete(swipes);
  await scratch.db.delete(userProfiles);
  await scratch.db.delete(jobPostings);
  await scratch.db.delete(profiles);
});

describe("the Search cursor", () => {
  it("round-trips the sort key it was built from", () => {
    const cursor = {
      createdAt: new Date("2026-01-01T09:00:00.000Z"),
      id: NO_SUCH_PROFILE,
    };

    expect(decodeSearchCursor(encodeSearchCursor(cursor))).toEqual(cursor);
  });

  it.each([
    ["not base64 at all", "!!!!"],
    [
      "base64 of something else entirely",
      Buffer.from("hello").toString("base64url"),
    ],
    [
      "a timestamp with no id",
      Buffer.from("2026-01-01T09:00:00.000Z").toString("base64url"),
    ],
    [
      "an id that is not a uuid",
      Buffer.from("2026-01-01T09:00:00.000Z nope").toString("base64url"),
    ],
  ])("rejects %s", (_description, raw) => {
    expect(decodeSearchCursor(raw)).toBeNull();
  });
});

describe("searching the Catalogue by Sector and Stage", () => {
  it("ORs within a Sector list: either Sector matches", async () => {
    await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });
    await seedSiblings(scratch.db, {
      name: "Startup 1",
      sources: [{ source: "yc", sector: "fintech", stage: "seed" }],
      minute: 1,
    });
    await seedSiblings(scratch.db, {
      name: "Startup 2",
      sources: [{ source: "yc", sector: "security", stage: "seed" }],
      minute: 2,
    });

    const page = await search({ sectors: ["ai-ml", "fintech"] });

    expect(names(page)).toEqual(["Startup 1", "Startup 0"]);
  });

  it("ORs within a Stage list: either Stage matches", async () => {
    await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "pre-seed",
    });
    await seedSiblings(scratch.db, {
      name: "Startup 1",
      sources: [{ source: "yc", sector: "ai-ml", stage: "growth" }],
      minute: 1,
    });
    await seedSiblings(scratch.db, {
      name: "Startup 2",
      sources: [{ source: "yc", sector: "ai-ml", stage: "seed" }],
      minute: 2,
    });

    const page = await search({ stages: ["pre-seed", "growth"] });

    expect(names(page)).toEqual(["Startup 1", "Startup 0"]);
  });

  it("includes Not stated when the Stage list asks for it", async () => {
    await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "not-stated",
    });

    const page = await search({ stages: ["not-stated"] });

    expect(names(page)).toEqual(["Startup 0"]);
  });

  it("ANDs Sector and Stage together: both must match", async () => {
    await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });
    await seedSiblings(scratch.db, {
      name: "Startup 1",
      // Matches the Sector but not the Stage asked for.
      sources: [{ source: "yc", sector: "ai-ml", stage: "growth" }],
      minute: 1,
    });

    const page = await search({ sectors: ["ai-ml"], stages: ["seed"] });

    expect(names(page)).toEqual(["Startup 0"]);
  });

  it("constrains nothing when a filter is empty", async () => {
    await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });
    await seedSiblings(scratch.db, {
      name: "Startup 1",
      sources: [{ source: "yc", sector: "fintech", stage: "growth" }],
      minute: 1,
    });

    // An empty Stage list constrains no Stage, so only the Sector narrows it.
    const page = await search({ sectors: ["ai-ml"] });

    expect(names(page)).toEqual(["Startup 0"]);
  });

  it("hides an Archived Company Profile", async () => {
    await seedSiblings(scratch.db, {
      name: "Gone Co",
      sources: [
        { source: "show-hn", sector: "ai-ml", archived: "retired-source" },
      ],
    });

    const page = await search({ sectors: ["ai-ml"] });

    expect(names(page)).toEqual([]);
  });

  it("shows one row per company, the newest matching Sibling", async () => {
    const [older, newer] = await seedSiblings(scratch.db, {
      name: "Paired Co",
      sources: [
        { source: "yc", sector: "ai-ml", stage: "seed" },
        { source: "speedrun", sector: "ai-ml", stage: "seed" },
      ],
    });

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles).toHaveLength(1);
    expect(page.profiles[0]?.id).toEqual(newer);
    expect([older]).toHaveLength(1);
  });

  it("shows a company under the Sibling that matches, even when a newer Sibling does not", async () => {
    const [matching] = await seedSiblings(scratch.db, {
      name: "Paired Co",
      sources: [
        { source: "yc", sector: "ai-ml", stage: "seed" },
        { source: "speedrun", sector: "fintech", stage: "seed" },
      ],
    });

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles.map((profile) => profile.id)).toEqual([matching]);
  });

  it("carries the Source's own company description, which the row's own Source wrote", async () => {
    await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles[0]?.description).toEqual("Seeded for the Deck.");
  });

  it("carries the matching Sibling's own description, never another Sibling's", async () => {
    await seedSiblings(scratch.db, {
      name: "Paired Co",
      sources: [
        { source: "yc", sector: "ai-ml", stage: "seed" },
        { source: "speedrun", sector: "fintech", stage: "seed" },
      ],
    });

    const page = await search({ sectors: ["ai-ml"] });

    // `seedSiblings` writes "Found by <source>." as each row's description, so which Sibling
    // answered is readable off the field itself. Search fills nothing from a Sibling.
    expect(page.profiles[0]?.description).toEqual("Found by yc.");
  });

  it("lists a company nobody has swiped with no decision", async () => {
    await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles[0]?.decision).toBeNull();
  });

  it("names a Kept company's decision", async () => {
    const [id] = await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });

    await asUser(scratch.db, JACK, (tx) =>
      recordSwipe(tx, { userId: JACK, profileId: id!, decision: "keep" }),
    );

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles[0]?.decision).toEqual("keep");
  });

  it("names a Passed company's decision", async () => {
    const [id] = await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });

    await asUser(scratch.db, JACK, (tx) =>
      recordSwipe(tx, { userId: JACK, profileId: id!, decision: "pass" }),
    );

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles[0]?.decision).toEqual("pass");
  });

  it("names a company's decision even when it was recorded against a different Sibling", async () => {
    const [shown, other] = await seedSiblings(scratch.db, {
      name: "Paired Co",
      sources: [
        { source: "yc", sector: "ai-ml", stage: "seed" },
        { source: "speedrun", sector: "fintech", stage: "seed" },
      ],
    });

    await asUser(scratch.db, JACK, (tx) =>
      recordSwipe(tx, { userId: JACK, profileId: other!, decision: "keep" }),
    );

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles.map((profile) => profile.id)).toEqual([shown]);
    expect(page.profiles[0]?.decision).toEqual("keep");
  });

  it("pages results and ends with a null cursor", async () => {
    await seedProfiles(scratch.db, {
      count: 3,
      sector: "ai-ml",
      stage: "seed",
    });

    const first = await search({ sectors: ["ai-ml"], limit: 2 });

    expect(names(first)).toEqual(["Startup 2", "Startup 1"]);
    expect(first.nextCursor).toEqual(expect.any(String));

    const decoded = decodeSearchCursor(first.nextCursor!);
    expect(decoded).not.toBeNull();

    const last = await search({
      sectors: ["ai-ml"],
      limit: 2,
      cursor: decoded!,
    });

    expect(names(last)).toEqual(["Startup 0"]);
    expect(last.nextCursor).toBeNull();
  });
});

describe("the opened card's Sibling-filled fields", () => {
  it("fills the website, Founders and links from a Sibling that states them, and names every Source", async () => {
    const WEBSITE = "https://sprocket.example.com";
    const FOUNDERS = [{ name: "Ada Lovelace", role: "CEO" }];
    const LINKS = { twitter: "https://twitter.com/sprocket" };

    const [, newer] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [
        {
          source: "show-hn",
          sector: "ai-ml",
          website: WEBSITE,
          founders: FOUNDERS,
          links: LINKS,
        },
        // The newer Sibling states none of the three, so the search page's own row (this
        // one, per "newest first") leaves them to the fill.
        { source: "ycombinator", sector: "ai-ml" },
      ],
    });

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles.map((profile) => profile.id)).toEqual([newer]);
    expect(page.profiles[0]?.website).toEqual(WEBSITE);
    expect(page.profiles[0]?.founders).toEqual(FOUNDERS);
    expect(page.profiles[0]?.links).toEqual(LINKS);
    expect(page.profiles[0]?.sources).toEqual(["show-hn", "ycombinator"]);
  });

  it("carries hiring counts above zero when a Sibling has an open posting", async () => {
    const [older, newer] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [
        { source: "show-hn", sector: "ai-ml" },
        { source: "ycombinator", sector: "ai-ml" },
      ],
    });
    await addOpenPosting(older!, "Engineer");

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles.map((profile) => profile.id)).toEqual([newer]);
    expect(page.profiles[0]?.hiring.open).toBeGreaterThan(0);
  });

  it("carries its own values, and null or [] where it states nothing, for a company with no Siblings", async () => {
    const [id] = await seedProfiles(scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });

    const page = await search({ sectors: ["ai-ml"] });

    expect(page.profiles.map((profile) => profile.id)).toEqual([id]);
    expect(page.profiles[0]?.website).toBeNull();
    expect(page.profiles[0]?.founders).toBeNull();
    expect(page.profiles[0]?.links).toBeNull();
    // `seedProfiles` writes `source: "seed"`, so the row names itself as its only Source.
    expect(page.profiles[0]?.sources).toEqual(["seed"]);
    expect(page.profiles[0]?.hiring).toEqual({
      open: 0,
      internships: 0,
      bayArea: 0,
    });
  });
});
