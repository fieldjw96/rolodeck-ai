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

import { jobBoards, jobPostings } from "../../../../../db/schema";
import { seedSiblings } from "../../../../../db/testing/seed-profiles";
import {
  startRouteHarness,
  type RouteHarness,
} from "../../../../../lib/api/testing/route-harness";
import { findHiddenText } from "../../../../../lib/testing/hidden-text-scan";
import { hostileFixtureFor } from "../../../../../lib/testing/hostile-text-fixtures";
import { GET } from "./route";

let harness: RouteHarness;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => harness.cookies,
    set: () => {},
  }),
}));

vi.mock("../../../../../db/connection", () => ({
  getDb: () => harness.scratch.db,
}));

const NO_SUCH_PROFILE = "3f0d2f4e-1f6a-4a5c-9f42-6f1e0c7d2b31";

const read = (id: string) =>
  GET(new NextRequest(`http://localhost/api/profiles/${id}/roles`), {
    params: Promise.resolve({ id }),
  });

type RolesBody = {
  roles: Record<string, unknown>[];
  has_board: boolean;
};

const readOk = async (id: string): Promise<RolesBody> => {
  const response = await read(id);

  expect(response.status).toBe(200);

  return (await response.json()) as RolesBody;
};

async function addPosting(
  profileId: string,
  title: string,
  overrides: Partial<{ postedAt: Date | null; closedAt: Date | null }> = {},
) {
  await harness.scratch.db.insert(jobPostings).values({
    profileId,
    provider: "lever",
    externalId: title.toLowerCase().replace(/\s+/g, "-"),
    title,
    location: "San Francisco, CA",
    employmentType: "full-time",
    isInternship: false,
    isBayArea: true,
    url: `https://jobs.lever.co/acme/${title.toLowerCase().replace(/\s+/g, "-")}`,
    postedAt: overrides.postedAt ?? null,
    closedAt: overrides.closedAt ?? null,
  });
}

async function addBoard(profileId: string) {
  await harness.scratch.db.insert(jobBoards).values({
    profileId,
    provider: "lever",
    board: "acme",
    boardUrl: "https://acme.example/careers",
    checkedAt: new Date(),
    status: "ok",
  });
}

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

describe("GET /api/profiles/:id/roles without a session", () => {
  it("answers 401 rather than redirecting to /login", async () => {
    harness.signOut();

    const response = await read(NO_SUCH_PROFILE);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "not signed in" });
  });
});

describe("GET /api/profiles/:id/roles", () => {
  it("answers 422 naming id when the id is not a Profile id", async () => {
    const response = await read("not-a-uuid");

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "id",
    });
  });

  it("answers 404 for a Profile id nothing in the Catalogue has", async () => {
    const response = await read(NO_SUCH_PROFILE);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not found" });
  });

  it("lists this company's open postings, newest posted_at first", async () => {
    const [id] = await harness.seed(1);
    await addBoard(id!);
    await addPosting(id!, "Older Posting", {
      postedAt: new Date("2026-09-01T00:00:00.000Z"),
    });
    await addPosting(id!, "Newer Posting", {
      postedAt: new Date("2026-10-01T00:00:00.000Z"),
    });

    const body = await readOk(id!);

    expect(body.roles.map((role) => role.title)).toEqual([
      "Newer Posting",
      "Older Posting",
    ]);
    expect(body.has_board).toBe(true);
  });

  it("excludes closed postings", async () => {
    const [id] = await harness.seed(1);
    await addBoard(id!);
    await addPosting(id!, "Open Role");
    await addPosting(id!, "Closed Role", { closedAt: new Date() });

    const body = await readOk(id!);

    expect(body.roles.map((role) => role.title)).toEqual(["Open Role"]);
  });

  it("answers 'No open roles' state (empty roles, has_board true) for a board that lists nothing open", async () => {
    const [id] = await harness.seed(1);
    await addBoard(id!);

    const body = await readOk(id!);

    expect(body).toEqual({ roles: [], has_board: true });
  });

  it("answers has_board false for a company whose site links no board", async () => {
    const [id] = await harness.seed(1);

    const body = await readOk(id!);

    expect(body).toEqual({ roles: [], has_board: false });
  });

  it("sends each role's fields in the wire shape the card reads", async () => {
    const [id] = await harness.seed(1);
    await addPosting(id!, "Summer Intern", {
      postedAt: new Date("2026-06-01T00:00:00.000Z"),
    });

    const body = await readOk(id!);

    expect(body.roles).toEqual([
      {
        title: "Summer Intern",
        location: "San Francisco, CA",
        employment_type: "full-time",
        is_internship: false,
        url: "https://jobs.lever.co/acme/summer-intern",
        posted_at: "2026-06-01T00:00:00.000Z",
      },
    ]);
  });
});

/**
 * Ticket #481's own guard for a posting `recordBoardCheck`'s `sanitizePosting` never
 * sanitised — a row written before this Ticket's migration. Inserted straight into
 * `job_postings`, bypassing the write path entirely, the same reason the other two routes' own
 * versions of this test write straight into `profiles`.
 */
describe("GET /api/profiles/:id/roles against a row ingest never sanitised", () => {
  it("sends no hidden text on the wire, and keeps the visible title and location", async () => {
    const [id] = await harness.seed(1);
    await harness.scratch.db.insert(jobPostings).values({
      profileId: id!,
      provider: "lever",
      externalId: "hostile-posting",
      title: hostileFixtureFor("Senior Robotics Engineer"),
      location: hostileFixtureFor("San Francisco, CA"),
      employmentType: "full-time",
      isInternship: false,
      isBayArea: true,
      url: "https://jobs.lever.co/acme/hostile-posting",
      postedAt: null,
      closedAt: null,
    });

    const body = await readOk(id!);

    expect(findHiddenText(JSON.stringify(body))).toEqual([]);
    expect(body.roles[0]).toMatchObject({
      title: "Senior Robotics Engineer",
      location: "San Francisco, CA",
    });
  });
});

/**
 * docs/adr/0031: an Archived Company Profile is hidden from every signed-in read, and the Roles
 * tab is one of them. Asserted at the wire as well as against `readOpenRoles` and
 * `readHasJobBoard`, the way `GET /api/profiles` asserts it: this is what a browser can see,
 * and an id survives in a bookmark or a stale card long after the migration archived its row.
 */
describe("GET /api/profiles/:id/roles and an Archived company", () => {
  it("answers 404 for an Archived Company Profile, not 200 with its roles", async () => {
    const [archived] = await seedSiblings(harness.scratch.db, {
      name: "Gone Co",
      sources: [{ source: "show-hn", archived: "retired-source" }],
    });
    await addBoard(archived!);
    await addPosting(archived!, "Platform Engineer");

    const response = await read(archived!);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not found" });
  });

  it("answers for the live Sibling of a company whose other Sibling is Archived", async () => {
    const [live, archived] = await seedSiblings(harness.scratch.db, {
      name: "Paired Co",
      sources: [
        { source: "ycombinator" },
        { source: "show-hn", archived: "retired-source" },
      ],
    });
    await addBoard(live!);
    await addPosting(live!, "Backend Engineer");
    await addPosting(archived!, "Platform Engineer");

    // 200, because the company is not Archived — it lost one Source's row and keeps its record
    // — and with the live row's own roles rather than the Archived row's.
    const body = await readOk(live!);

    expect(body.roles.map((role) => role.title)).toEqual(["Backend Engineer"]);
    expect(body.has_board).toBe(true);
  });
});
