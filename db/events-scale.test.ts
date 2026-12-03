// @vitest-environment node
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assignCompanyIds } from "./company-identity";
import { diaryToday, readDiary } from "./events";
import { asUser } from "./rls";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";

/**
 * The Diary at a size large enough to make an N+1 visible, per Ticket #446's own test: at
 * least 500 upcoming Events, 100 Kept companies and thousands of Attendances. #431's Deck
 * regression is the lesson this guards against — a query per row that a 20-row fixture could
 * never show — so the Possible and Loosely-linked rules have to classify every Event out of the
 * two queries `readDiary` already issues (the reader's Kept companies, once, and the Events
 * themselves), never one query per Event.
 */

const JACK = "11111111-1111-1111-1111-111111111111";
const TODAY = "2026-09-13";

const COMPANIES = 200;
const KEPT_COMPANIES = 100;
const EVENTS = 500;

/** Generous against PGlite's own overhead, same reasoning as `db/deck-scale.test.ts`'s own
 * budget: this runs Postgres compiled to WebAssembly, single-threaded, on whatever CI hands
 * out, and still comfortably inside the Ticket's 2-second figure. */
const DIARY_BUDGET_MS = 2_000;

let scratch: ScratchDb;

/**
 * 200 Company Profiles across every Sector, 500 upcoming Events spread across the Diary's own
 * 60-day window, and about 2,500 Attendances linking them — five profiles per Event, offset so
 * the attendees spread across the whole Catalogue rather than clustering on a few rows.
 */
async function seedDiaryAtScale(): Promise<void> {
  await scratch.client.exec(`
    insert into companies (id)
    select gen_random_uuid() from generate_series(1, ${COMPANIES});

    insert into profiles (
      source, name, description, sector, stage, website, provenance, company_id, created_at
    )
    select
      'yc',
      'Startup ' || n,
      'Seeded for the Diary at Catalogue scale.',
      (array[
        'ai-ml', 'developer-tools', 'data-infrastructure', 'saas-enterprise',
        'fintech', 'health-bio', 'security', 'hardware-robotics',
        'climate-energy', 'consumer-marketplace', 'vertical-saas', 'other'
      ])[1 + (n % 12)],
      'seed',
      'https://startup' || n || '.example.com',
      jsonb_build_object(
        'name', 'scraped', 'description', 'scraped', 'sector', 'enriched',
        'stage', 'jack', 'website', 'scraped', 'location', null,
        'founders', null, 'links', null
      ),
      company_id,
      timestamptz '2026-01-01 09:00:00+00' + (n || ' minutes')::interval
    from (
      select id as company_id, row_number() over (order by id) - 1 as n
      from companies
    ) c;

    -- 500 upcoming Events inside the Diary's 60-day window, every seventh one naming the first
    -- Kept company in its own title, so the Possible rule has some real matching to do rather
    -- than classifying every row by the Loosely-linked rule alone. Every Event's own start_time
    -- encodes \`n\`, which only 500 of the day's 1,440 minutes can, so \`resolveEvents\` never
    -- collapses two of these into one Event on the strength of a shared title and start — the
    -- identity rules are db/events.test.ts's own business, not this seed's.
    insert into events (source, external_id, name, start_date, start_time, location, url)
    select
      'luma',
      'diary-scale-' || n,
      case
        when n % 7 = 0 then 'Startup 0 Launch Night'
        else 'Diary Scale Event ' || n
      end,
      (date '${TODAY}' + (n % 55))::date,
      make_time((n / 60)::int % 24, n % 60, 0),
      case when n % 3 = 0 then 'San Francisco, CA' else null end,
      'https://example.com/diary-scale-' || n
    from generate_series(1, ${EVENTS}) as n;

    -- Five Attendances per Event, deterministic rather than drawn from a fresh
    -- gen_random_uuid() each run, so the tier mix below cannot flake between runs. Ordering
    -- Company Profiles by \`created_at\` reads back the same \`n\` they were seeded with, since
    -- "Startup 0" is the earliest row and "Startup 199" the latest.
    insert into event_attendances (event_id, profile_id)
    select e.id, pr.id
    from (
      select
        id,
        (regexp_match(external_id, 'diary-scale-(\\d+)'))[1]::int - 1 as en
      from events
      where source = 'luma' and external_id like 'diary-scale-%'
    ) e
    cross join lateral (
      select id
      from profiles
      order by created_at
      offset (
        case
          -- Title-matching Events draw only from the un-Kept half, so the Possible rule has
          -- Events with no Attendance at all to classify by title alone.
          when e.en % 7 = 0 then ${KEPT_COMPANIES} + ((e.en * 5) % ${COMPANIES - KEPT_COMPANIES})
          -- A share of the rest draw only from the un-Kept half too, with no title match, so
          -- the Loosely-linked rule has Events to classify by Sector alone.
          when e.en % 11 = 0 then ${KEPT_COMPANIES} + ((e.en * 3) % ${COMPANIES - KEPT_COMPANIES})
          -- Everything else draws from the whole Catalogue, Kept half included, which is the
          -- bulk of the Diary and where the Confirmed rule does its work.
          else (e.en * 5) % ${COMPANIES}
        end
      )
      limit 5
    ) pr;

    analyze;
  `);

  // Siblings are assigned after the write, same as every other seed in this codebase.
  await assignCompanyIds(scratch.db);

  // Keeps the first 100 companies, which is what the Possible and Loosely-linked rules read
  // through `readKeptCompaniesForRelevance`.
  await scratch.client.query(
    `insert into swipes (user_id, profile_id, decision, decided_at)
     select $1, id, 'keep', timestamptz '2026-01-02 09:00:00+00'
     from (
       select id, split_part(name, ' ', 2)::int as n from profiles where source = 'yc'
     ) dealt
     where n < $2`,
    [JACK, KEPT_COMPANIES],
  );

  await scratch.client.exec("analyze;");
}

beforeAll(async () => {
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
  await seedDiaryAtScale();
}, 600_000);

afterAll(async () => {
  await scratch?.close();
});

describe("classifying the Diary at Catalogue scale", () => {
  it("has the scale the Ticket's own test asks for", async () => {
    const { rows } = await scratch.db.execute<{
      companies: string;
      events: string;
      kept: string;
      attendances: string;
    }>(sql`
      select
        (select count(*) from profiles) as companies,
        (select count(*) from events where external_id like 'diary-scale-%') as events,
        (select count(*) from swipes where decision = 'keep') as kept,
        (select count(*) from event_attendances) as attendances
    `);

    const row = rows[0]!;

    expect(Number(row.companies)).toBeGreaterThanOrEqual(COMPANIES);
    expect(Number(row.events)).toBeGreaterThanOrEqual(500);
    expect(Number(row.kept)).toBeGreaterThanOrEqual(100);
    expect(Number(row.attendances)).toBeGreaterThan(2_000);
  });

  it("reads the whole Diary, classified, inside the budget", async () => {
    const startedAt = performance.now();

    const diary = await asUser(scratch.db, JACK, (tx) =>
      readDiary(tx, {
        userId: JACK,
        today: diaryToday(new Date(`${TODAY}T12:00:00Z`)),
      }),
    );

    const ms = performance.now() - startedAt;

    expect(diary.length).toBeGreaterThanOrEqual(EVENTS);
    // Every tier has to be reachable at this scale, or the seed is not exercising the rules the
    // budget is meant to be measured against.
    const tiers = new Set(diary.map((event) => event.relevance));
    expect(tiers.has("confirmed")).toBe(true);
    expect(tiers.has("possible")).toBe(true);
    expect(tiers.has("loose")).toBe(true);

    expect(
      ms,
      `reading the Diary at Catalogue scale took ${Math.round(ms)}ms, over the ${DIARY_BUDGET_MS}ms budget — check for a query per Event rather than per Diary`,
    ).toBeLessThan(DIARY_BUDGET_MS);
  });
});
