// @vitest-environment node
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { asUser } from "./rls";
import { searchProfiles, searchQuery } from "./search";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";

const JACK = "11111111-1111-1111-1111-111111111111";

/**
 * About 7,500 Company Profiles, the same size `db/deck-scale.test.ts` seeds and for the same
 * reason: the Deck's #433 regression was invisible at 1,000 rows, and this is the one size that
 * would have caught it. Search has no `filled()` fields and no `undecidedBy`, so there is no
 * equivalent correlated subquery to regress here — this test exists to keep it that way, not
 * because one has been found.
 */
const COMPANIES = 6_800;

/**
 * Generous against what a flat `where sector = any(...) and stage = any(...)` over a 7,500-row
 * table costs natively — a handful of milliseconds — because this runs on PGlite, the same
 * WebAssembly Postgres `db/deck-scale.test.ts` budgets against, on whatever CI runner GitHub
 * hands out. Still far under the ~9.4s a *missing* index cost the Deck on native Postgres (#433):
 * the gap this has to catch is a correlated subquery reappearing, not a slow runner.
 */
const PAGE_BUDGET_MS = 3_000;

let scratch: ScratchDb;

/**
 * The Catalogue at scale, written as two statements rather than through `seedProfiles`, for the
 * same reason `db/deck-scale.test.ts` gives: thousands of individual inserts is minutes of CI for
 * fixtures that are not the thing under test.
 *
 * The mix exercises every branch `searchQuery` and `readDecisions` take:
 * - **every Sector and every Stage**, cycled, so an OR'd multi-select and an AND between the two
 *   both have rows to find and rows to leave out;
 * - **Siblings**, every tenth company carrying a second row with a different Sector, so the
 *   one-per-company window has survivors to pick among rather than one row per partition always;
 * - **Archived rows**, so `notArchived` is doing work;
 * - **rows with no `company_id`**, the `'profile:' || id` half of `companyPartition`;
 * - **swipes**, spread across the Catalogue, so `readDecisions` reads a real, not empty, join.
 */
async function seedCatalogueAtScale(): Promise<void> {
  await scratch.client.exec(`
    insert into companies (id)
    select gen_random_uuid() from generate_series(1, ${COMPANIES});

    insert into profiles (
      source, name, description, sector, stage, provenance,
      company_id, archived_at, archived_reason, created_at
    )
    select
      case
        when n % 97 = 0 then 'sec-form-d'
        when n % 89 = 0 then 'show-hn'
        else 'yc'
      end,
      'Startup ' || n,
      'Seeded for Search at Catalogue scale.',
      (array[
        'ai-ml', 'developer-tools', 'data-infrastructure', 'saas-enterprise',
        'fintech', 'health-bio', 'security', 'hardware-robotics',
        'climate-energy', 'consumer-marketplace', 'vertical-saas', 'other'
      ])[1 + (n % 12)],
      -- (n / 12) % 6 rather than n % 6: 6 divides 12, so a Stage cycled by n % 6 would be
      -- fully determined by the Sector cycled by n % 12, and no Sector would ever meet every
      -- Stage. The quotient cycles independently of the remainder, so every Sector/Stage pair
      -- actually occurs across 6,800 rows.
      (array[
        'pre-seed', 'seed', 'series-a', 'series-b-plus', 'growth', 'not-stated'
      ])[1 + ((n / 12) % 6)],
      jsonb_build_object(
        'name', 'scraped', 'description', 'scraped', 'sector', 'enriched',
        'stage', 'jack', 'website', null, 'location', null, 'founders', null,
        'links', null
      ),
      case when n % 49 = 0 then null else company_id end,
      case when n % 31 = 0 then timestamptz '2026-11-01 09:00:00+00' else null end,
      case when n % 31 = 0 then 'source-stated-exit' else null end,
      timestamptz '2026-01-01 09:00:00+00' + (n || ' minutes')::interval
    from (
      select id as company_id, row_number() over (order by id) - 1 as n
      from companies
    ) company;

    -- The second Source's row for every tenth company: the same company_id, a different Sector,
    -- which is what gives the one-per-company window real Siblings to choose among.
    insert into profiles (
      source, name, description, sector, stage, provenance,
      company_id, archived_at, archived_reason, created_at
    )
    select
      'speedrun',
      first.name,
      'Also found by Speedrun.',
      (array[
        'ai-ml', 'developer-tools', 'data-infrastructure', 'saas-enterprise',
        'fintech', 'health-bio', 'security', 'hardware-robotics',
        'climate-energy', 'consumer-marketplace', 'vertical-saas', 'other'
      ])[1 + ((n + 1) % 12)],
      first.stage,
      jsonb_build_object(
        'name', 'scraped', 'description', 'scraped', 'sector', 'enriched',
        'stage', 'jack', 'website', null, 'location', null, 'founders', null,
        'links', null
      ),
      first.company_id,
      case when n % 40 = 0 then timestamptz '2026-11-01 09:00:00+00' else null end,
      case when n % 40 = 0 then 'source-stated-exit' else null end,
      first.created_at + interval '30 seconds'
    from (
      select
        name, stage, company_id, created_at,
        split_part(name, ' ', 2)::int as n
      from profiles
      where source = 'yc' and company_id is not null
    ) first
    where n % 10 = 0;
  `);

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

  await scratch.client.exec("analyze;");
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

/** `EXPLAIN (ANALYSE)` of `searchQuery` for one Sector and one Stage, as the signed-in User. */
async function explainSearch(): Promise<string> {
  return asUser(scratch.db, JACK, async (tx) => {
    const query = searchQuery(tx, {
      sectors: ["ai-ml"],
      stages: ["seed"],
      limit: 20,
    });

    const { rows } = (await tx.execute(
      sql`explain (analyse, verbose) ${query.getSQL()}`,
    )) as { rows: Record<string, string>[] };

    return rows.map((row) => String(Object.values(row)[0])).join("\n");
  });
}

/** Every line of `plan` that is a plan node run more than once — `loops` greater than one, the
 * signature of a correlated subquery re-executed per outer row, which is exactly the shape
 * `searchQuery` has no subquery to produce. */
function repeatedNodes(plan: string): string[] {
  return plan
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^->/.test(line))
    .filter((line) => {
      const loops = /loops=(\d+)/.exec(line);

      return loops !== null && Number(loops[1]) > 1;
    });
}

async function timeSearch(overrides: {
  sectors?: string[];
  stages?: string[];
}): Promise<{ names: string[]; ms: number }> {
  const startedAt = performance.now();
  const page = await asUser(scratch.db, JACK, (tx) =>
    searchProfiles(tx, {
      userId: JACK,
      sectors: overrides.sectors ?? [],
      stages: overrides.stages ?? [],
      limit: 20,
    }),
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

describe("searching the first page of a Catalogue-sized Search", () => {
  it("has the Catalogue the regression needs to be visible at", async () => {
    const counts = await countRow(sql`
      select
        (select count(*) from profiles) as total,
        (select count(*) from profiles where source = 'speedrun') as siblings,
        (select count(*) from profiles where archived_at is not null) as archived,
        (select count(*) from profiles where company_id is null) as unassigned,
        (select count(*) from swipes) as swipes
    `);

    expect(counts.total).toBeGreaterThan(7_000);
    expect(counts.siblings).toBeGreaterThan(500);
    expect(counts.archived).toBeGreaterThan(100);
    expect(counts.unassigned).toBeGreaterThan(100);
    expect(counts.swipes).toBeGreaterThan(300);
  });

  it("searches a Sector and a Stage together inside the budget", async () => {
    const { names, ms } = await timeSearch({
      sectors: ["ai-ml"],
      stages: ["seed"],
    });

    expect(names.length).toBeGreaterThan(0);
    expect(
      ms,
      `searching Sector+Stage took ${Math.round(ms)}ms, over the ${PAGE_BUDGET_MS}ms budget`,
    ).toBeLessThan(PAGE_BUDGET_MS);
  });

  it("searches a Sector alone inside the budget", async () => {
    const { names, ms } = await timeSearch({ sectors: ["ai-ml"] });

    expect(names.length).toBeGreaterThan(0);
    expect(
      ms,
      `searching Sector alone took ${Math.round(ms)}ms, over the ${PAGE_BUDGET_MS}ms budget`,
    ).toBeLessThan(PAGE_BUDGET_MS);
  });

  it("searches a Stage alone inside the budget", async () => {
    const { names, ms } = await timeSearch({ stages: ["seed"] });

    expect(names.length).toBeGreaterThan(0);
    expect(
      ms,
      `searching Stage alone took ${Math.round(ms)}ms, over the ${PAGE_BUDGET_MS}ms budget`,
    ).toBeLessThan(PAGE_BUDGET_MS);
  });

  it("plans the search with no plan node scanning the Catalogue more than once", async () => {
    const plan = await explainSearch();

    expect(
      repeatedNodes(plan),
      `the search plan re-runs a node per outer row, which is a correlated subquery #433's regression shape. Plan:\n${plan}`,
    ).toEqual([]);
  });
});
