// @vitest-environment node
import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  startRouteHarness,
  type RouteHarness,
} from "../../../lib/api/testing/route-harness";
import { findHiddenText } from "../../../lib/testing/hidden-text-scan";
import { hostileFixtureFor } from "../../../lib/testing/hostile-text-fixtures";
import { seedProfiles, seedSiblings } from "../../../db/testing/seed-profiles";
import { POST as keep } from "../profiles/[id]/keep/route";
import { GET } from "./route";

let harness: RouteHarness;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => harness.cookies,
    set: () => {},
  }),
}));

vi.mock("../../../db/connection", () => ({
  getDb: () => harness.scratch.db,
}));

type SearchBody = {
  profiles: Record<string, unknown>[];
  next_cursor: string | null;
};

const find = (query = "") =>
  GET(new NextRequest(`http://localhost/api/search${query}`), undefined);

const found = async (query = "") => {
  const response = await find(query);

  expect(response.status).toBe(200);

  return (await response.json()) as SearchBody;
};

const names = (body: SearchBody) =>
  body.profiles.map((profile) => profile.name);

beforeAll(async () => {
  harness = await startRouteHarness();

  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", harness.backend.url);
  vi.stubEnv(
    "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
    harness.backend.publishableKey,
  );
}, 60_000);

afterAll(async () => {
  await harness?.close();
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  await harness.clear();
  await harness.signIn();
});

describe("GET /api/search without a session", () => {
  it("answers 401 rather than redirecting to /login", async () => {
    harness.signOut();

    const response = await find("?sector=ai-ml");

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "not signed in" });
  });
});

describe("GET /api/search with no filter", () => {
  it("does not load the Catalogue: an empty page even when Profiles exist", async () => {
    await seedProfiles(harness.scratch.db, {
      count: 2,
      sector: "ai-ml",
      stage: "seed",
    });

    await expect(found()).resolves.toEqual({ profiles: [], next_cursor: null });
  });
});

describe("GET /api/search?sector=", () => {
  it("ORs within the Sector list", async () => {
    await seedProfiles(harness.scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });
    await seedSiblings(harness.scratch.db, {
      name: "Startup 1",
      sources: [{ source: "yc", sector: "fintech", stage: "seed" }],
      minute: 1,
    });
    await seedSiblings(harness.scratch.db, {
      name: "Startup 2",
      sources: [{ source: "yc", sector: "security", stage: "seed" }],
      minute: 2,
    });

    expect(names(await found("?sector=ai-ml&sector=fintech"))).toEqual([
      "Startup 1",
      "Startup 0",
    ]);
  });
});

describe("GET /api/search?sector=&stage=", () => {
  it("ANDs Sector and Stage together", async () => {
    await seedProfiles(harness.scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });
    await seedSiblings(harness.scratch.db, {
      name: "Startup 1",
      sources: [{ source: "yc", sector: "ai-ml", stage: "growth" }],
      minute: 1,
    });

    expect(names(await found("?sector=ai-ml&stage=seed"))).toEqual([
      "Startup 0",
    ]);
  });
});

describe("GET /api/search and an Archived company", () => {
  it("hides it", async () => {
    await seedSiblings(harness.scratch.db, {
      name: "Gone Co",
      sources: [
        { source: "show-hn", sector: "ai-ml", archived: "retired-source" },
      ],
    });

    expect(names(await found("?sector=ai-ml"))).toEqual([]);
  });
});

describe("GET /api/search and a company already swiped", () => {
  it("still lists it, with the decision named", async () => {
    const [id] = await seedProfiles(harness.scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });

    const response = await keep(
      new NextRequest(`http://localhost/api/profiles/${id}/keep`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: id! }) },
    );

    expect(response.status).toBe(200);

    const body = await found("?sector=ai-ml");

    expect(body.profiles[0]).toMatchObject({
      name: "Startup 0",
      decision: "keep",
    });
  });
});

describe("GET /api/search's row shape", () => {
  it("sends the description the Search tab's rows show, with the rest of the row", async () => {
    await seedProfiles(harness.scratch.db, {
      count: 1,
      sector: "ai-ml",
      stage: "seed",
    });

    const body = await found("?sector=ai-ml");

    expect(body.profiles[0]).toMatchObject({
      name: "Startup 0",
      description: "Seeded for the Deck.",
      sector: "ai-ml",
      stage: "seed",
      decision: null,
    });
  });

  it("sends the opened card's website, Founders, links, Sources and Hiring badge, in the same keys and shapes GET /api/profiles sends them", async () => {
    const WEBSITE = "https://sprocket.example.com";
    const FOUNDERS = [{ name: "Ada Lovelace", role: "CEO" }];
    const LINKS = { twitter: "https://twitter.com/sprocket" };

    await seedSiblings(harness.scratch.db, {
      name: "Sprocket",
      sources: [
        {
          source: "show-hn",
          sector: "ai-ml",
          website: WEBSITE,
          founders: FOUNDERS,
          links: LINKS,
        },
        { source: "ycombinator", sector: "ai-ml" },
      ],
    });

    const body = await found("?sector=ai-ml");

    expect(body.profiles[0]).toMatchObject({
      website: WEBSITE,
      founders: FOUNDERS,
      links: LINKS,
      sources: ["show-hn", "ycombinator"],
      hiring: { open: 0, internships: 0, bay_area: 0 },
    });
  });
});

describe("GET /api/search with input it will not accept", () => {
  it("answers 422 naming sector for an unknown Sector slug", async () => {
    const response = await find("?sector=banana");

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "sector",
    });
  });

  it("answers 422 naming stage for an unknown Stage slug", async () => {
    const response = await find("?stage=banana");

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "stage",
    });
  });

  it.each([
    ["a limit of zero", "?sector=ai-ml&limit=0"],
    ["a limit above the maximum", "?sector=ai-ml&limit=51"],
    ["a limit that is not a number", "?sector=ai-ml&limit=banana"],
  ])("answers 422 naming limit for %s", async (_description, query) => {
    const response = await find(query);

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "limit",
    });
  });

  it("answers 422 naming cursor for a cursor it never issued", async () => {
    const response = await find("?sector=ai-ml&cursor=not-a-cursor");

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "cursor",
    });
  });
});

/**
 * Ticket #481's own guard for a row `sanitizeCandidate` has not sanitised — a row written
 * before this Ticket's migration, or by an ingest path a future Ticket adds. `seedSiblings`
 * writes straight into `profiles`, the way a Source's own insert would, so the hostile `name`,
 * `description` and `location` below reach `GET /api/search` exactly as unsanitised as a row
 * from before this Ticket. `wireText`, which `toJson` now runs over every one of them, is what
 * this asserts caught it anyway.
 */
describe("GET /api/search against a row ingest never sanitised", () => {
  it("sends no hidden text on the wire, and keeps the visible name, description and location", async () => {
    await seedSiblings(harness.scratch.db, {
      name: hostileFixtureFor("Acme"),
      sources: [
        {
          source: "yc",
          sector: "ai-ml",
          location: hostileFixtureFor("San Francisco, CA"),
        },
      ],
    });

    const body = await found("?sector=ai-ml");

    expect(findHiddenText(JSON.stringify(body))).toEqual([]);
    expect(body.profiles[0]).toMatchObject({
      name: "Acme",
      location: "San Francisco, CA",
    });
  });
});

describe("GET /api/search paging", () => {
  it("pages results and ends with a null cursor", async () => {
    await seedProfiles(harness.scratch.db, {
      count: 3,
      sector: "ai-ml",
      stage: "seed",
    });

    const first = await found("?sector=ai-ml&limit=2");

    expect(names(first)).toEqual(["Startup 2", "Startup 1"]);
    expect(first.next_cursor).toEqual(expect.any(String));

    const last = await found(
      `?sector=ai-ml&limit=2&cursor=${first.next_cursor}`,
    );

    expect(names(last)).toEqual(["Startup 0"]);
    expect(last.next_cursor).toBeNull();
  });
});
