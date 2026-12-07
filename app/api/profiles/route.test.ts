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
import { swipes } from "../../../db/schema";
import { seedSiblings } from "../../../db/testing/seed-profiles";
import { POST as keep } from "./[id]/keep/route";
import { POST as pass } from "./[id]/pass/route";
import { GET } from "./route";

let harness: RouteHarness;

// The cookies a browser would send. `next/headers` is the only way a route handler can read
// them, so this is where a test says "signed in" or "signed out".
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => harness.cookies,
    set: () => {},
  }),
}));

// The in-process Postgres stands in for Supabase's. Everything above it — the query, the
// transaction that drops to the `authenticated` role, the policies — is the real thing.
vi.mock("../../../db/connection", () => ({
  getDb: () => harness.scratch.db,
}));

type DeckBody = {
  profiles: Record<string, unknown>[];
  next_cursor: string | null;
};

const deal = (query = "") =>
  GET(new NextRequest(`http://localhost/api/profiles${query}`), undefined);

const dealt = async (query = "") => {
  const response = await deal(query);

  expect(response.status).toBe(200);

  return (await response.json()) as DeckBody;
};

const names = (body: DeckBody) => body.profiles.map((profile) => profile.name);

const swipe = (route: typeof keep, id: string): Promise<Response> =>
  route(
    new NextRequest(`http://localhost/api/profiles/${id}/keep`, {
      method: "POST",
    }),
    { params: Promise.resolve({ id }) },
  );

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

describe("GET /api/profiles without a session", () => {
  it("answers 401 rather than redirecting to /login", async () => {
    harness.signOut();

    const response = await deal();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "not signed in" });
  });
});

describe("GET /api/profiles", () => {
  it("deals an empty page when the Deck is empty", async () => {
    await expect(dealt()).resolves.toEqual({ profiles: [], next_cursor: null });
  });

  it("deals a partial page with no cursor when the whole Deck fits", async () => {
    await harness.seed(3);

    const body = await dealt();

    // Newest Profile first, so the last one seeded is the first one dealt.
    expect(names(body)).toEqual(["Startup 2", "Startup 1", "Startup 0"]);
    expect(body.next_cursor).toBeNull();
  });

  it("deals the Deck a page at a time and ends with a null cursor", async () => {
    await harness.seed(3);

    const first = await dealt("?limit=2");

    expect(names(first)).toEqual(["Startup 2", "Startup 1"]);
    expect(first.next_cursor).toEqual(expect.any(String));

    const last = await dealt(`?limit=2&cursor=${first.next_cursor}`);

    expect(names(last)).toEqual(["Startup 0"]);
    expect(last.next_cursor).toBeNull();
  });

  it("never deals more Profiles than the default page size", async () => {
    await harness.seed(21);

    const body = await dealt();

    expect(body.profiles).toHaveLength(20);
    expect(body.next_cursor).not.toBeNull();
  });

  it("puts the Profile on the wire with its provenance and without its owner", async () => {
    await harness.seed(1);

    const [profile] = (await dealt()).profiles;

    expect(Object.keys(profile ?? {}).sort()).toEqual([
      "created_at",
      "description",
      "founders",
      // This company's open-role counts, from `readHiringSummary`. See docs/adr/0029.
      "hiring",
      "id",
      "links",
      "location",
      "name",
      "provenance",
      "sector",
      // Every Source that found the company, which is a fact about it rather than about the row
      // dealt — `source` itself stays off the wire. See docs/adr/0028.
      "sources",
      "stage",
      "website",
    ]);
    expect(profile?.sources).toEqual(["seed"]);
    expect(profile?.hiring).toEqual({ open: 0, internships: 0, bay_area: 0 });
    expect(profile?.provenance).toEqual({
      name: "scraped",
      description: "scraped",
      sector: "enriched",
      stage: "jack",
      website: null,
      location: null,
      founders: null,
      links: null,
    });
  });

  // The Catalogue half of docs/adr/0019: the Deck is the same for every signed-in User.
  it("deals a Company Profile nobody has swiped, whoever is asking", async () => {
    await harness.seed(2);

    expect(names(await dealt())).toEqual(["Startup 1", "Startup 0"]);
  });
});

describe("GET /api/profiles?filter=kept", () => {
  it("lists an empty Watchlist as an empty page, not an error", async () => {
    await harness.seed(1);

    await expect(dealt("?filter=kept")).resolves.toEqual({
      profiles: [],
      next_cursor: null,
    });
  });

  it("lists every Kept Profile, newest decision first, and never a Passed one", async () => {
    const [older, newer] = await harness.seed(2);

    await swipe(keep, older!);
    await swipe(pass, newer!);
    await swipe(keep, newer!);

    expect(names(await dealt("?filter=kept"))).toEqual([
      "Startup 1",
      "Startup 0",
    ]);
  });

  // The personal half: another User's Keep of a shared Company Profile is not this one's.
  it("deals nobody else's Kept Profiles", async () => {
    const [shared] = await harness.seed(2);
    await harness.scratch.db.insert(swipes).values({
      userId: harness.strangerId,
      profileId: shared!,
      decision: "keep",
    });

    await expect(dealt("?filter=kept")).resolves.toEqual({
      profiles: [],
      next_cursor: null,
    });
  });
});

/**
 * docs/adr/0031: an Archived Company Profile is hidden from every signed-in read, and the only
 * list of companies a User reaches is this endpoint — the Deck and the Watchlist, through the
 * same handler. Asserted here, at the wire, as well as against `readDeckPage` and
 * `readKeptProfiles` themselves: this is what a browser can actually see.
 */
describe("GET /api/profiles and an Archived company", () => {
  it("deals neither an Archived lone company nor lists it as Kept", async () => {
    const [live] = await harness.seed(1);
    const [archived] = await seedSiblings(harness.scratch.db, {
      name: "Gone Co",
      sources: [{ source: "show-hn", archived: "retired-source" }],
      minute: 10,
    });

    await swipe(keep, archived!);

    expect(names(await dealt())).toEqual(["Startup 0"]);
    expect(names(await dealt("?filter=kept"))).toEqual([]);
    expect([live]).toHaveLength(1);
  });

  it("deals and lists the live Sibling of a company whose other Sibling is Archived", async () => {
    const [live, archived] = await seedSiblings(harness.scratch.db, {
      name: "Paired Co",
      sources: [
        { source: "ycombinator" },
        { source: "show-hn", archived: "retired-source" },
      ],
    });

    expect((await dealt()).profiles.map((profile) => profile.id)).toEqual([
      live,
    ]);

    // Kept under the Archived Sibling, and so shown under the live one: the reader Kept the
    // company, and archiving a Source's row is not a reason to lose that.
    await swipe(keep, archived!);

    expect(
      (await dealt("?filter=kept")).profiles.map((profile) => profile.id),
    ).toEqual([live]);
  });
});

/**
 * Ticket #481's own guard for a row `sanitizeCandidate` has not sanitised, the same reason
 * `GET /api/search`'s own version of this test exists: `seedSiblings` writes straight into
 * `profiles`, so the hostile `name`, `description`, `location` and founder `name`/`role`/`bio`
 * below reach `GET /api/profiles` exactly as unsanitised as a row from before this Ticket.
 */
describe("GET /api/profiles against a row ingest never sanitised", () => {
  it("sends no hidden text on the wire, and keeps every visible field", async () => {
    await seedSiblings(harness.scratch.db, {
      name: hostileFixtureFor("Acme"),
      sources: [
        {
          source: "yc",
          location: hostileFixtureFor("San Francisco, CA"),
          founders: [
            {
              name: hostileFixtureFor("Ada Example"),
              role: hostileFixtureFor("Co-founder & CEO"),
              bio: hostileFixtureFor("Built robots before this."),
            },
          ],
        },
      ],
    });

    const body = await dealt();

    expect(findHiddenText(JSON.stringify(body))).toEqual([]);
    expect(body.profiles[0]).toMatchObject({
      name: "Acme",
      location: "San Francisco, CA",
      founders: [
        {
          name: "Ada Example",
          role: "Co-founder & CEO",
          bio: "Built robots before this.",
        },
      ],
    });
  });
});

describe("GET /api/profiles with input it will not accept", () => {
  it("answers 422 naming filter for a filter this endpoint does not know", async () => {
    const response = await deal("?filter=banana");

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "filter",
    });
  });

  it.each([
    ["a limit of zero", "?limit=0"],
    ["a limit above the maximum", "?limit=51"],
    ["a limit that is not a number", "?limit=banana"],
    ["a fractional limit", "?limit=1.5"],
    ["a negative limit", "?limit=-1"],
  ])("answers 422 naming limit for %s", async (_description, query) => {
    const response = await deal(query);

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "limit",
    });
  });

  it.each([
    ["a cursor it never issued", "?cursor=not-a-cursor"],
    ["an empty cursor", "?cursor="],
    [
      "a cursor with the timestamp tampered with",
      `?cursor=${Buffer.from("0 yesterday 3f0d2f4e-1f6a-4a5c-9f42-6f1e0c7d2b31").toString("base64url")}`,
    ],
  ])("answers 422 naming cursor for %s", async (_description, query) => {
    const response = await deal(query);

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "cursor",
    });
  });
});
