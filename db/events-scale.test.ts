// @vitest-environment node
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assignCompanyIds } from "./company-identity";
import { readDiary } from "./events";
import { asUser } from "./rls";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";

/**
 * The Diary at the size the Catalogue actually is, the way `db/deck-scale.test.ts` is for the
 * Deck: the Ticket's own lesson from the #431 Deck regression is that a query per row, or a
 * JavaScript loop that queries per row, is invisible at the size every other test uses and very
 * visible at Catalogue scale. `readDiary` reads the reader's Kept companies and every Event's
 * full attendee list through two statements each selected once, and classifies every Event
 * against both, in memory, by `lib/diary/relevance.ts` — so the budget and the query count
 * below should hold however many Events, Kept companies or Attendances there are.
 */

const JACK = "11111111-1111-1111-1111-111111111111";

/** Comfortably past 500 Events, 100 Kept companies, with thousands of Attendances between
 * them — the Ticket's own numbers for a seeded test. */
const EVENTS = 520;
const COMPANIES = 420;
const KEPT_COMPANIES = 110;
const ATTENDEES_PER_EVENT = 6;

/** Far enough in the future, and spread widely enough, that every seeded Event is upcoming and
 * none collides with `DIARY_EXCLUDED_TITLE_PATTERNS`. */
const TODAY = "2026-12-10";

/**
 * How long `readDiary` may take at this scale. The Ticket's own number: under two seconds on
 * CI's Postgres. This runs on PGlite instead — Postgres compiled to WebAssembly,
 * single-threaded — which `db/deck-scale.test.ts` found slower than native Postgres rather than
 * faster, so a budget that holds here holds there with room to spare.
 */
const READ_BUDGET_MS = 2_000;

let scratch: ScratchDb;

/**
 * 420 Company Profiles — the first `KEPT_COMPANIES` of them Kept by Jack — 520 upcoming Events,
 * and `EVENTS * ATTENDEES_PER_EVENT` Attendances linking them, written as four bulk statements
 * rather than through the ordinary per-row seeding helpers: thousands of individual inserts,
 * each followed by `persistEvents`' own matching pass, is minutes of CI for fixtures that are
 * not the thing under test. `company_id` is assigned afterwards, in one pass, exactly as
 * `persistProfiles` leaves it for a real ingest run.
 *
 * A sixth of the companies state a website, so the Possible tier's link rule has something to
 * match against at scale too; every Sector in `SECTOR_VALUES` is represented, cycling, so the
 * Loose tier's Sector sets are not trivially either empty or everything.
 */
async function seedDiaryAtScale(): Promise<void> {
  await scratch.client.exec(`
    insert into profiles (
      source, name, description, sector, stage, website, provenance, created_at
    )
    select
      'seed',
      'Company ' || n,
      'Seeded for the Diary at Catalogue scale.',
      (array[
        'ai-ml', 'developer-tools', 'data-infrastructure', 'saas-enterprise',
        'fintech', 'health-bio', 'security', 'hardware-robotics',
        'climate-energy', 'consumer-marketplace', 'vertical-saas', 'other'
      ])[1 + (n % 12)],
      'seed',
      case when n % 6 = 0 then 'https://company' || n || '.example.com' else null end,
      jsonb_build_object(
        'name', 'scraped', 'description', 'scraped', 'sector', 'enriched', 'stage', 'jack',
        'website', case when n % 6 = 0 then 'scraped' else null end,
        'location', null, 'founders', null, 'links', null
      ),
      timestamptz '2026-01-01 09:00:00+00' + (n || ' minutes')::interval
    from generate_series(0, ${COMPANIES - 1}) as n;

    insert into events (source, external_id, name, start_date, url)
    select
      'techmeme-events',
      'scale-event-' || n,
      'Scale Event ' || n,
      (date '${TODAY}' + (n % 90) * interval '1 day')::date,
      'https://example.com/scale-event-' || n
    from generate_series(0, ${EVENTS - 1}) as n;
  `);

  await assignCompanyIds(scratch.db);

  await scratch.client.query(
    `insert into swipes (user_id, profile_id, decision, decided_at)
     select $1, id, 'keep', timestamptz '2026-12-01 09:00:00+00'
     from (
       select id, split_part(name, ' ', 2)::int as n from profiles where source = 'seed'
     ) company
     where n < ${KEPT_COMPANIES}`,
    [JACK],
  );

  // `ATTENDEES_PER_EVENT` distinct companies per Event, picked by ordering on a hash of the
  // pair rather than `random()`, so a failing run is reproducible rather than flaking on which
  // rows happened to be picked.
  await scratch.client.exec(`
    insert into event_attendances (event_id, profile_id)
    select e.id, picked.id
    from events e
    cross join lateral (
      select id from profiles
      order by md5(e.id::text || id::text)
      limit ${ATTENDEES_PER_EVENT}
    ) picked;

    analyze;
  `);
}

async function countRow(
  query: ReturnType<typeof sql>,
): Promise<Record<string, number>> {
  const { rows } = await scratch.db.execute<Record<string, string>>(query);
  const row = rows[0];

  expect(row).toBeDefined();

  return Object.fromEntries(
    Object.entries(row!).map(([key, value]) => [key, Number(value)]),
  );
}

beforeAll(async () => {
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
  await seedDiaryAtScale();
}, 600_000);

afterAll(async () => {
  await scratch?.close();
});

describe("reading a Catalogue-sized Diary", () => {
  it("has the Events, Kept companies and Attendances the regression needs to be visible at", async () => {
    const counts = await countRow(sql`
      select
        (select count(*) from events) as events,
        (select count(*) from swipes where decision = 'keep') as kept,
        (select count(*) from event_attendances) as attendances
    `);

    expect(counts.events).toBeGreaterThanOrEqual(500);
    expect(counts.kept).toBeGreaterThanOrEqual(100);
    expect(counts.attendances).toBeGreaterThan(2_000);
  });

  it("reads the whole Diary inside the budget", async () => {
    const startedAt = performance.now();
    const diary = await asUser(scratch.db, JACK, (tx) =>
      readDiary(tx, { userId: JACK, today: TODAY }),
    );
    const ms = performance.now() - startedAt;

    expect(diary.length).toBeGreaterThanOrEqual(500);
    expect(
      ms,
      `reading a Catalogue-sized Diary took ${Math.round(ms)}ms, over the ${READ_BUDGET_MS}ms budget`,
    ).toBeLessThan(READ_BUDGET_MS);
  });

  it("classifies every Event without a query per Event", async () => {
    const spy = vi.spyOn(scratch.client, "query");

    await asUser(scratch.db, JACK, (tx) =>
      readDiary(tx, { userId: JACK, today: TODAY }),
    );

    const queriesIssued = spy.mock.calls.length;
    spy.mockRestore();

    // A handful of statements for the whole read — the User Profile, the Kept companies (plus
    // their hiring counts), and the Events themselves — none of which scales with how many of
    // the 520 Events or 110 Kept companies there are. If `readDiary` or
    // `classifyEventRelevance`'s caller ever queried per Event or per Kept company, this would
    // be in the hundreds rather than the single digits.
    expect(
      queriesIssued,
      `readDiary issued ${queriesIssued} queries for 520 Events and 110 Kept companies`,
    ).toBeLessThan(10);
  });
});
