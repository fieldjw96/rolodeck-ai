// @vitest-environment node
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { BAY_AREA } from "../lib/location/bay-area";
import { dealtQuery, DEFAULT_PAGE_SIZE, readDeckPage } from "./deck";
import { asUser } from "./rls";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";
import { readUserProfile, writeUserProfile } from "./user-profile";

/**
 * The Deck at the size the Catalogue actually is, which is the one size the unit tests never
 * looked at. On 2 Dec 2026 a Bay Area User's first page took about 50 seconds in the browser:
 * ADR 0034 had put `filledLocationCity` into both `dealableByArea` and `deckScore`'s area
 * term, both of which compare `companyKeyOf`'s expression, and `profiles_company_id_idx`
 * cannot serve an expression — so Postgres seq-scanned the whole Catalogue once per SubPlan
 * loop. A 7,300-row Catalogue went from ~190ms to ~9.4s; a 1,000-row one stayed at ~156ms,
 * which is why every existing test stayed green. See #433 and `profiles_company_key_idx`.
 *
 * So this test is deliberately two assertions, not one. The budget catches the cost; the
 * `EXPLAIN` catches the cause, and would fail on the day somebody changes `companyKeyOf`
 * without changing the index to match even if a faster CI runner still happened to clear the
 * budget.
 */

const JACK = "11111111-1111-1111-1111-111111111111";

/**
 * About 7,500 Company Profiles: 6,800 companies, every tenth of which a second Source also
 * found, which comes to 7,452 rows. The RCA measured 7,300 on local Postgres 17 and this is
 * deliberately the same size — the regression is invisible at 1,000 rows.
 */
const COMPANIES = 6_800;

/**
 * How long the first page may take. Generous against the ~190ms a healthy 7,300-row Catalogue
 * took on native Postgres 17, because this runs on PGlite — Postgres compiled to WebAssembly,
 * single-threaded, on whatever CI runner GitHub hands out — and a budget that flakes gets
 * deleted. It is still an order of magnitude under the ~9.4s the missing index cost on native
 * Postgres, and the unindexed plan is slower under WebAssembly rather than faster, so the gap
 * this has to detect is far wider than the margin it allows for a loaded runner.
 */
const FIRST_PAGE_BUDGET_MS = 4_000;

let scratch: ScratchDb;

/**
 * The Catalogue at scale, written as four statements rather than through `seedProfiles`: 7,500
 * rows one `insert` at a time, each followed by a pass of `assignCompanyIds`, is minutes of CI
 * for fixtures that are not the thing under test. `company_id` is therefore written here
 * directly, in the shape `assignCompanyIds` leaves — Siblings sharing one id, and a share of
 * the rows still null because the assignment runs after the write and not inside it
 * (docs/adr/0028). The identity rules themselves are tested in `db/company-identity.test.ts`.
 *
 * What the mix is for, since each of these is a branch the expensive subqueries take:
 * - **40% null locations**, so `filled()`'s Sibling subquery is actually reached rather than
 *   short-circuited by `coalesce` on the row's own value;
 * - **40% Bay Area, 20% elsewhere**, so `dealableByArea` has rows to omit and rows to keep;
 * - **Siblings**, every tenth company carrying two rows, one of which states a location the
 *   other does not, which is the case ADR 0034 exists for;
 * - **Archived rows** and **Retired-Source rows**, so `notArchived` and `fromLiveSource` are
 *   both doing work;
 * - **rows with no `company_id`**, which is the `'profile:' || id` half of `companyKeyOf` —
 *   the half an index on `company_id` alone can never answer.
 */
async function seedCatalogueAtScale(): Promise<void> {
  await scratch.client.exec(`
    insert into companies (id)
    select gen_random_uuid() from generate_series(1, ${COMPANIES});

    insert into profiles (
      source, name, description, sector, stage, location, provenance,
      company_id, archived_at, archived_reason, created_at
    )
    select
      -- A Retired Source for about 2% of the Catalogue, as docs/adr/0025 leaves it.
      case
        when n % 97 = 0 then 'sec-form-d'
        when n % 89 = 0 then 'show-hn'
        else 'yc'
      end,
      'Startup ' || n,
      'Seeded for the Deck at Catalogue scale.',
      (array[
        'ai-ml', 'developer-tools', 'data-infrastructure', 'saas-enterprise',
        'fintech', 'health-bio', 'security', 'hardware-robotics',
        'climate-energy', 'consumer-marketplace', 'vertical-saas', 'other'
      ])[1 + (n % 12)],
      (array[
        'pre-seed', 'seed', 'series-a', 'series-b-plus', 'growth', 'not-stated'
      ])[1 + (n % 6)],
      location,
      jsonb_build_object(
        'name', 'scraped',
        'description', 'scraped',
        'sector', 'enriched',
        'stage', 'jack',
        'website', null,
        'location', case when location is null then null else 'scraped' end,
        'founders', null,
        'links', null
      ),
      -- Every 49th row is one the assignment has not reached, so it keys on its own id.
      case when n % 49 = 0 then null else company_id end,
      case when n % 31 = 0 then timestamptz '2026-11-01 09:00:00+00' else null end,
      case when n % 31 = 0 then 'source-stated-exit' else null end,
      timestamptz '2026-01-01 09:00:00+00' + (n || ' minutes')::interval
    from (
      select
        id as company_id,
        row_number() over (order by id) - 1 as n
      from companies
    ) company
    cross join lateral (
      select case n % 5
        when 0 then null
        when 1 then null
        when 2 then 'San Francisco, CA'
        when 3 then 'Palo Alto, CA'
        else 'Austin, TX'
      end as location
    ) place;

    -- The second Source's row for every tenth company: the same company_id, so they are
    -- Siblings, and a location where the first row has none, which is what ADR 0034's filled
    -- location is about. A quarter of them are Archived, so a live Sibling still has to be
    -- dealt in their place (docs/adr/0031).
    insert into profiles (
      source, name, description, sector, stage, location, provenance,
      company_id, archived_at, archived_reason, created_at
    )
    select
      'speedrun',
      first.name,
      'Also found by Speedrun.',
      first.sector,
      first.stage,
      case when n % 20 = 0 then 'Berkeley, CA' else 'Seattle, WA' end,
      jsonb_build_object(
        'name', 'scraped',
        'description', 'scraped',
        'sector', 'enriched',
        'stage', 'jack',
        'website', null,
        'location', 'scraped',
        'founders', null,
        'links', null
      ),
      first.company_id,
      case when n % 40 = 0 then timestamptz '2026-11-01 09:00:00+00' else null end,
      case when n % 40 = 0 then 'source-stated-exit' else null end,
      first.created_at + interval '30 seconds'
    from (
      select
        name, sector, stage, company_id, created_at,
        split_part(name, ' ', 2)::int as n
      from profiles
      where source = 'yc' and company_id is not null
    ) first
    where n % 10 = 0;
  `);

  // Hundreds of swipes, the mix the RCA seeded — Keeps on a Watchlist and Passes from earlier
  // sessions — spread across the Catalogue so `undecidedBy` excludes companies from every part
  // of the Deck's order rather than one end of it.
  await scratch.client.query(
    `insert into swipes (user_id, profile_id, decision, decided_at)
     select $1, id, case when n % 5 = 0 then 'keep' else 'pass' end,
            timestamptz '2026-12-01 09:00:00+00'
     from (
       select id, split_part(name, ' ', 2)::int as n
       from profiles
       where source = 'yc'
     ) dealt
     where n % 16 = 0`,
    [JACK],
  );

  // Last, so the planner's statistics cover the swipes too: `analyze` before them left
  // `undecidedBy`'s semi-join planning against an empty table, which is not the shape anyone's
  // Deck is planned against.
  await scratch.client.exec("analyze;");
}

/** One row of counts, each a `count(*)` Postgres answers as a string, read back as numbers. */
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

/**
 * `EXPLAIN (ANALYSE)` of the statement that cuts the page — `dealtQuery`, which is what
 * `readDeckPage` runs — as the signed-in User, so the policies the plan is made under are the
 * ones production plans under.
 */
async function explainDealtPage(): Promise<string> {
  return asUser(scratch.db, JACK, async (tx) => {
    const userProfile = await readUserProfile(tx, JACK);
    const dealt = dealtQuery(tx, {
      userId: JACK,
      userProfile,
      limit: DEFAULT_PAGE_SIZE,
    });

    // `Database` is the shape every query in `db/` is written against, and its `execute` is
    // not generic over the row, so the one column `EXPLAIN` answers with is narrowed here.
    const { rows } = (await tx.execute(
      sql`explain (analyse, verbose) ${dealt.getSQL()}`,
    )) as { rows: Record<string, string>[] };

    return rows.map((row) => String(Object.values(row)[0])).join("\n");
  });
}

/**
 * Every line of `plan` that is a sequential scan of `profiles` under one of the Deck's
 * correlated subqueries — `filler`, which is `filled()`'s alias, or `sibling`, which is
 * `undecidedBy`'s — and that the plan ran more than once.
 *
 * `loops` is how "under a SubPlan" is read off the plan text, and it is read rather than
 * assumed: a correlated subquery is re-executed per row, which is exactly what makes a
 * sequential scan inside one cost 9 seconds instead of 5 milliseconds. A single scan of the
 * Catalogue, `loops=1`, is a perfectly good plan for a one-shot semi-join and not what this
 * is looking for, so asserting on the alias alone would fail the day the planner picks a hash
 * join for `undecidedBy` — on the strength of a plan that is not the regression.
 */
function repeatedSiblingSeqScans(plan: string): string[] {
  return plan
    .split("\n")
    .map((line) => line.trim())
    .filter((line) =>
      /^->\s+Seq Scan on \S*profiles (filler|sibling)/.test(line),
    )
    .filter((line) => {
      const loops = /loops=(\d+)/.exec(line);

      return loops === null || Number(loops[1]) > 1;
    });
}

/** The first page, and how long it took to deal. */
async function timeFirstPage(): Promise<{ names: string[]; ms: number }> {
  const startedAt = performance.now();
  const page = await asUser(scratch.db, JACK, (tx) =>
    readDeckPage(tx, { userId: JACK, limit: DEFAULT_PAGE_SIZE }),
  );

  return {
    names: page.profiles.map((profile) => profile.name),
    ms: performance.now() - startedAt,
  };
}

beforeAll(async () => {
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
  await seedCatalogueAtScale();
}, 600_000);

afterAll(async () => {
  await scratch?.close();
});

describe("dealing the first page of a Catalogue-sized Deck", () => {
  it("has the Catalogue the regression needs to be visible at", async () => {
    const counts = await countRow(sql`
      select
        (select count(*) from profiles) as total,
        (select count(*) from profiles where source = 'speedrun') as siblings,
        (select count(*) from profiles where archived_at is not null) as archived,
        (select count(*) from profiles where company_id is null) as unassigned,
        (select count(*) from profiles where location is null) as no_location,
        (select count(*) from swipes) as swipes
    `);

    expect(counts.total).toBeGreaterThan(7_000);
    expect(counts.siblings).toBeGreaterThan(500);
    expect(counts.archived).toBeGreaterThan(100);
    expect(counts.unassigned).toBeGreaterThan(100);
    // About 40% of the base rows state no location, per the Ticket's mix.
    expect(counts.no_location).toBeGreaterThan(2_000);
    expect(counts.swipes).toBeGreaterThan(300);
  });

  it("deals a Bay Area reader their first page inside the budget", async () => {
    await writeUserProfile(scratch.db, JACK, {
      sectors: [],
      stages: [],
      area: BAY_AREA,
      excluded_sectors: [],
    });

    const { names, ms } = await timeFirstPage();

    expect(names).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(
      ms,
      `dealing the first Bay Area page took ${Math.round(ms)}ms, over the ${FIRST_PAGE_BUDGET_MS}ms budget: see profiles_company_key_idx`,
    ).toBeLessThan(FIRST_PAGE_BUDGET_MS);
  });

  it("deals a reader who has stated no area their first page inside the budget", async () => {
    await writeUserProfile(scratch.db, JACK, {
      sectors: [],
      stages: [],
      area: null,
      excluded_sectors: [],
    });

    const { names, ms } = await timeFirstPage();

    expect(names).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(
      ms,
      `dealing the first page with no area stated took ${Math.round(ms)}ms, over the ${FIRST_PAGE_BUDGET_MS}ms budget`,
    ).toBeLessThan(FIRST_PAGE_BUDGET_MS);
  });

  it("plans the dealt page with no Sibling subquery scanning the Catalogue", async () => {
    await writeUserProfile(scratch.db, JACK, {
      sectors: [],
      stages: [],
      area: BAY_AREA,
      excluded_sectors: [],
    });

    const plan = await explainDealtPage();

    // The outer scan of `profiles` is deliberately not asserted on: reading the Catalogue once
    // is what dealing the Deck is. What must not happen is reading it again per row.
    expect(
      repeatedSiblingSeqScans(plan),
      `the dealt page re-scans the Catalogue inside a correlated subquery, which is #433's regression. Plan:\n${plan}`,
    ).toEqual([]);

    // And the index is the reason, named, so a rename or a drift in `companyKeyOf` fails here
    // with the cause rather than only in the budget above on a slow day.
    expect(plan).toContain("profiles_company_key_idx");
  });
});
