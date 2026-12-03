// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Ticket #442: `db/deck-scale.test.ts` is the one place anything proves the Deck still deals
 * its first page at Catalogue scale inside a budget, and `EXPLAIN`s the cause rather than only
 * the symptom. It runs under `npm run test` in `ci.yml`'s `ci` job, which is already a required
 * status check on `main` with no path filter — so every pull request already runs it to
 * completion before it can merge. That is a fact about GitHub's branch ruleset, not a file this
 * repo tracks (see docs/adr/0012), so it cannot be asserted here directly.
 *
 * What this guards instead is the three ways a later Run could quietly stop that from being
 * true without anyone having to say so: deleting or gutting the scale test itself, excluding it
 * from the test run without excluding anything else, or loosening the one CI step that runs it.
 * Each is a file this repo does track, so each gets its own assertion. See #431 and #433 for
 * why the thing being guarded exists at all.
 */

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const stepSchema = z.looseObject({
  run: z.string().optional(),
  if: z.string().optional(),
  "continue-on-error": z.unknown().optional(),
});

const workflowSchema = z.object({
  on: z.object({
    pull_request: z.unknown(),
  }),
  jobs: z.record(
    z.string(),
    z.looseObject({
      if: z.string().optional(),
      steps: z.array(stepSchema),
    }),
  ),
});

const workflow = workflowSchema.parse(
  parse(read("../.github/workflows/ci.yml")),
);
const ciJob = workflow.jobs.ci;
if (ciJob === undefined) throw new Error('ci.yml has no "ci" job');

const pkg = z
  .object({ scripts: z.record(z.string(), z.string()) })
  .parse(JSON.parse(read("../package.json")));

const vitestConfig = read("../vitest.config.mts");
const deckScaleTest = read("../db/deck-scale.test.ts");

describe("the Catalogue-scale Deck check cannot be dropped and still auto-merge", () => {
  it("runs the whole test suite on every pull request, with no path filter to skip it on", () => {
    // `pull_request:` with nothing after the colon, not an object naming `paths` or
    // `paths-ignore` — the job runs for every pull request regardless of what it touches.
    expect(workflow.on.pull_request).toBeNull();
  });

  it("gives the ci job no if:, so nothing can make it skip rather than run", () => {
    expect(ciJob.if).toBeUndefined();
  });

  it("runs npm run test as an ordinary, blocking step of the ci job", () => {
    const testStep = ciJob.steps.find((step) => step.run === "npm run test");
    expect(
      testStep,
      'ci.yml\'s ci job must run "npm run test" verbatim',
    ).toBeDefined();
    expect(testStep!.if).toBeUndefined();
    expect(testStep!["continue-on-error"]).toBeUndefined();
  });

  it("runs vitest with no flag that could skip a file, via the one script ci.yml calls", () => {
    expect(pkg.scripts.test).toBe("vitest run");
  });

  it("keeps vitest's own include and exclude globs wide enough to reach db/deck-scale.test.ts", () => {
    expect(vitestConfig).toMatch(
      /include:\s*\[\s*"\*\*\/\*\.test\.\{ts,tsx\}"\s*,?\s*\]/,
    );
    expect(vitestConfig).toMatch(
      /exclude:\s*\[\s*"node_modules\/\*\*"\s*,\s*"\.next\/\*\*"\s*,?\s*\]/,
    );
    // Neither glob may grow a special case for this one file.
    expect(vitestConfig).not.toMatch(/deck-scale/);
  });

  it("still seeds the Catalogue at the scale the #431 regression needed to be visible at", () => {
    expect(deckScaleTest).toContain("const COMPANIES = 6_800;");
  });

  it("still budgets the first page and names the index the budget is a proxy for", () => {
    expect(deckScaleTest).toContain("const FIRST_PAGE_BUDGET_MS = 4_000;");
    expect(deckScaleTest).toContain(
      'it("deals a Bay Area reader their first page inside the budget"',
    );
    expect(deckScaleTest).toContain(
      'it("deals a reader who has stated no area their first page inside the budget"',
    );
  });

  it("still EXPLAINs the dealt query itself, not only the page cut from it", () => {
    // `dealtQuery` is what `readDeckPage` runs; asserting on that name rather than on
    // `readDeckPage`'s return value is what catches a plan that only looks fast because the
    // page was cut after the expensive part already ran.
    expect(deckScaleTest).toContain("dealtQuery(tx, {");
    expect(deckScaleTest).toContain("explain (analyse, verbose)");
  });

  it("still fails on a repeated Seq Scan of profiles inside a Sibling or filler SubPlan", () => {
    expect(deckScaleTest).toContain(
      "/^->\\s+Seq Scan on \\S*profiles (filler|sibling)/",
    );
    expect(deckScaleTest).toContain(
      'it("plans the dealt page with no Sibling subquery scanning the Catalogue"',
    );
    expect(deckScaleTest).toContain("profiles_company_key_idx");
  });

  it("never skips, stubs, or isolates any part of the suite, which would leave every string above true while nothing ran", () => {
    // `describe.skip`, `it.skip`, `it.todo`, `it.skipIf`, `it.skip.each`, their `test.*`
    // aliases, and `.only` anywhere in the file all leave the name and body of a block as
    // literal text here — exactly what every assertion above reads — while Vitest does not run
    // it, or runs only some other block instead. That is the "excluded from the test run"
    // bypass itself, so it gets its own check rather than relying on the text match above to
    // notice it.
    expect(deckScaleTest).not.toMatch(
      /\b(describe|it|test)\s*\.\s*(skip|todo|only)/,
    );
  });
});
