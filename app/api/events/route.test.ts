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

import { eventAttendances, events, swipes } from "../../../db/schema";
import {
  startRouteHarness,
  type RouteHarness,
} from "../../../lib/api/testing/route-harness";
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

type DiaryBody = { events: Record<string, unknown>[]; kept_count: number };

const read = (query = "") =>
  GET(new NextRequest(`http://localhost/api/events${query}`), undefined);

const readOk = async (query = "") => {
  const response = await read(query);

  expect(response.status).toBe(200);

  return (await response.json()) as DiaryBody;
};

/** Far enough either side of the real today that the test does not depend on when it runs. */
const PAST = "2000-01-01";
const FUTURE = "2999-01-01";

async function addEvent(
  name: string,
  startDate: string,
  startTime: string | null = null,
): Promise<string> {
  const [row] = await harness.scratch.db
    .insert(events)
    .values({
      source: "luma",
      externalId: name,
      name,
      startDate,
      startTime,
      url: `https://example.com/${encodeURIComponent(name)}`,
    })
    .returning({ id: events.id });

  return row!.id;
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

describe("GET /api/events without a session", () => {
  it("answers 401 rather than redirecting to /login", async () => {
    harness.signOut();

    const response = await read();

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "not signed in" });
  });
});

describe("GET /api/events", () => {
  it("answers an empty Diary with no Events", async () => {
    await expect(readOk()).resolves.toEqual({ events: [], kept_count: 0 });
  });

  it("sends upcoming Events, each with the marking the query computed", async () => {
    const [profileId] = await harness.seed(1);
    const eventId = await addEvent("Sprocket Summit", FUTURE);
    await addEvent("Old Meetup", PAST);
    await harness.scratch.db
      .insert(eventAttendances)
      .values({ eventId, profileId: profileId! });
    await harness.scratch.db.insert(swipes).values({
      userId: harness.user.id,
      profileId: profileId!,
      decision: "keep",
    });

    await expect(readOk()).resolves.toEqual({
      events: [
        {
          id: eventId,
          name: "Sprocket Summit",
          start_date: FUTURE,
          start_time: null,
          end_date: null,
          location: null,
          url: "https://example.com/Sprocket%20Summit",
          important: true,
          kept_companies: ["Startup 0"],
          relevance: "confirmed",
          matched_companies: [{ name: "Startup 0", evidence: "attendance" }],
          past: false,
        },
      ],
      kept_count: 1,
    });
  });

  it("sends the start time an Event's Source stated, and null where it stated none", async () => {
    await addEvent("Evening Mixer", FUTURE, "18:00");
    await addEvent("All Day Conference", FUTURE);

    const body = await readOk();

    // `HH:MM`, with the seconds Postgres sends back already trimmed by `readDiary`.
    expect(
      body.events.map((event) => [event.name, event.start_time] as const),
    ).toEqual([
      ["All Day Conference", null],
      ["Evening Mixer", "18:00"],
    ]);
  });

  it("includes past Events when asked", async () => {
    await addEvent("Sprocket Summit", FUTURE);
    await addEvent("Old Meetup", PAST);

    const body = await readOk("?include=past");

    expect(body.events.map((event) => event.name)).toEqual([
      "Old Meetup",
      "Sprocket Summit",
    ]);
    expect(body.events.map((event) => event.past)).toEqual([true, false]);
  });

  // The two halves of docs/adr/0019 for the Diary: every User sees the Event, and only the
  // User who Kept the attending company sees it marked.
  it("sends an Event nobody in particular gathered, to whoever is asking", async () => {
    await addEvent("Their Event", FUTURE);

    const body = await readOk();

    expect(body.events.map((event) => event.name)).toEqual(["Their Event"]);
  });

  it("marks an Event possible when a Kept company's name is in the title, with no Attendance", async () => {
    const [profileId] = await harness.seed(1);
    await addEvent("Startup 0 Demo Night", FUTURE);
    await harness.scratch.db.insert(swipes).values({
      userId: harness.user.id,
      profileId: profileId!,
      decision: "keep",
    });

    const body = await readOk();

    expect(body.events).toEqual([
      expect.objectContaining({
        important: false,
        kept_companies: [],
        relevance: "possible",
        matched_companies: [{ name: "Startup 0", evidence: "title" }],
      }),
    ]);
  });

  it("sends 'none' and no matched companies for an Event nothing relates to", async () => {
    await addEvent("Their Event", FUTURE);

    const body = await readOk();

    expect(body.events).toEqual([
      expect.objectContaining({ relevance: "none", matched_companies: [] }),
    ]);
  });

  it("does not mark an Event important for somebody else's Keep", async () => {
    const [profileId] = await harness.seed(1);
    const eventId = await addEvent("Sprocket Summit", FUTURE);
    await harness.scratch.db
      .insert(eventAttendances)
      .values({ eventId, profileId: profileId! });
    await harness.scratch.db.insert(swipes).values({
      userId: harness.strangerId,
      profileId: profileId!,
      decision: "keep",
    });

    const body = await readOk();

    expect(body.events.map((event) => event.important)).toEqual([false]);
  });

  it("answers 422 naming the field for an include it does not know", async () => {
    const response = await read("?include=everything");

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid request",
      field: "include",
    });
  });
});

/**
 * `kept_count`, per Ticket #470: the reader's number of Kept companies, independent of whether
 * any Event matched anything and of `include=past`, so the Diary page can key its empty state
 * on Keeps rather than on matches.
 */
describe("GET /api/events kept_count", () => {
  it("is 0 with no Keep, even with Events present", async () => {
    await addEvent("Their Event", FUTURE);

    await expect(readOk()).resolves.toMatchObject({ kept_count: 0 });
  });

  it("counts a Kept company whose Events all classify as none", async () => {
    const [profileId] = await harness.seed(1);
    await addEvent("A Totally Unrelated Mixer", FUTURE);
    await harness.scratch.db.insert(swipes).values({
      userId: harness.user.id,
      profileId: profileId!,
      decision: "keep",
    });

    const body = await readOk();

    expect(body.kept_count).toBe(1);
    expect(body.events).toEqual([
      expect.objectContaining({ relevance: "none", matched_companies: [] }),
    ]);
  });

  it("is unaffected by include=past", async () => {
    const [profileId] = await harness.seed(1);
    await addEvent("Old Meetup", PAST);
    await harness.scratch.db.insert(swipes).values({
      userId: harness.user.id,
      profileId: profileId!,
      decision: "keep",
    });

    await expect(readOk("?include=past")).resolves.toMatchObject({
      kept_count: 1,
    });
  });
});
