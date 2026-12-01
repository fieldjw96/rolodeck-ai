// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { IngestReport } from "../../db/ingest";
import { profiles } from "../../db/schema";
import { createScratchDb, type ScratchDb } from "../../db/testing/scratch-db";
import {
  readSpeedrunCompanyFixture,
  type SpeedrunCompanyFixture,
} from "../testing/fixtures";
import type { AcceleratorClient } from "./accelerator-fetch";
import type { ScrapedProfile } from "./scraped-profile";
import {
  fetchSpeedrunProfiles,
  persistSpeedrunProfiles,
  runSpeedrunIngest,
  speedrunRunFailure,
  summariseSpeedrunRun,
  type SpeedrunPageFailure,
  type SpeedrunRun,
} from "./speedrun-run";
import {
  SPEEDRUN_LIST_URL,
  SPEEDRUN_SOURCE,
  speedrunCompanyUrl,
} from "./speedrun";

const JACK = "11111111-1111-1111-1111-111111111111";
const TODAY = "2026-11-30";

/** The two real company pages committed for `speedrun.test.ts`. Both parse. */
const SLUGS = ["abliteration", "alven"];

let fixtures: SpeedrunCompanyFixture[];
let scratch: ScratchDb;

const listPageWith = (slugs: readonly string[]): string =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: { list: { companies: slugs.map((slug) => ({ slug })) } },
    },
  })}</script>`;

/** Answers with a fixture's bytes for its page, `list` for the companies list, and 404 for the rest. */
function fixtureClient(
  list?: string,
): AcceleratorClient & { requested: string[] } {
  const requested: string[] = [];

  return {
    requested,
    get: async (sourceUrl) => {
      requested.push(sourceUrl);

      if (sourceUrl === SPEEDRUN_LIST_URL) {
        if (list === undefined) throw new Error(`${sourceUrl} answered 503`);
        return { sourceUrl, html: list };
      }

      const fixture = fixtures.find(
        (candidate) =>
          speedrunCompanyUrl(candidate.slug.replace(/^speedrun-/, "")) ===
          sourceUrl,
      );

      if (fixture === undefined) {
        throw new Error(`${sourceUrl} answered 404`);
      }

      return { sourceUrl, html: fixture.html };
    },
  };
}

beforeAll(async () => {
  fixtures = await Promise.all(
    SLUGS.map((slug) => readSpeedrunCompanyFixture(`speedrun-${slug}`)),
  );
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(profiles);
});

describe("fetchSpeedrunProfiles", () => {
  it("parses the pages that parse, and counts every other one with its slug, without stopping", async () => {
    const batch = await fetchSpeedrunProfiles(
      fixtureClient(),
      [...SLUGS, "gone"],
      TODAY,
    );

    expect(batch.profiles.map((profile) => profile.input.name).sort()).toEqual([
      "Abliteration.ai",
      "Alven",
    ]);
    expect(batch.failures).toEqual([
      {
        kind: "fetch",
        slug: "gone",
        reason: `${speedrunCompanyUrl("gone")} answered 404`,
      },
    ]);
  });

  it("stamps each Profile with the page it came from, and every one with a sourcePage", async () => {
    const batch = await fetchSpeedrunProfiles(
      fixtureClient(),
      ["abliteration"],
      TODAY,
    );
    const profile = batch.profiles[0]!;

    expect(profile.attribution.name).toEqual({
      sourceUrl: speedrunCompanyUrl("abliteration"),
      capturedAt: TODAY,
      provenance: "scraped",
    });
    expect(profile.input.links?.sourcePage).toBe(
      speedrunCompanyUrl("abliteration"),
    );
  });
});

describe("persistSpeedrunProfiles, against a real database", () => {
  it("inserts the first time and updates the second, under the a16z-speedrun Source", async () => {
    const batch = await fetchSpeedrunProfiles(fixtureClient(), SLUGS, TODAY);

    const first = await persistSpeedrunProfiles(scratch.db, batch.profiles);
    const second = await persistSpeedrunProfiles(scratch.db, batch.profiles);

    expect(first).toEqual({
      inserted: 2,
      updated: 0,
      rejected: 0,
      rejections: [],
    });
    expect(second).toEqual({
      inserted: 0,
      updated: 2,
      rejected: 0,
      rejections: [],
    });

    const rows = await scratch.db.select().from(profiles);

    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.source))).toEqual(
      new Set([SPEEDRUN_SOURCE]),
    );
    expect(rows.every((row) => row.stage === "not-stated")).toBe(true);
    expect(rows.every((row) => row.provenance.stage === "enriched")).toBe(true);
  });

  it("stores every row's links with a sourcePage, attributed scraped", async () => {
    const batch = await fetchSpeedrunProfiles(fixtureClient(), SLUGS, TODAY);
    await persistSpeedrunProfiles(scratch.db, batch.profiles);

    const rows = await scratch.db.select().from(profiles);

    for (const row of rows) {
      expect(row.links?.sourcePage).toBeDefined();
      expect(row.provenance.links).toBe("scraped");
    }
  });
});

describe("runSpeedrunIngest", () => {
  it("discovers from the list, fetches only the company pages it names, and writes what parsed", async () => {
    const client = fixtureClient(listPageWith([...SLUGS, "gone"]));

    const run = await runSpeedrunIngest(client, scratch.db, TODAY);

    expect(client.requested[0]).toBe(SPEEDRUN_LIST_URL);
    expect(run.slugs).toEqual([...SLUGS, "gone"]);
    expect(run.report.inserted).toBe(2);
    expect(run.batch.failures).toHaveLength(1);
    expect(speedrunRunFailure(run)).toBeUndefined();

    const again = await runSpeedrunIngest(
      fixtureClient(listPageWith([...SLUGS, "gone"])),
      scratch.db,
      TODAY,
    );

    expect(again.report).toMatchObject({ inserted: 0, updated: 2 });
  });

  it("throws, before fetching any company page, when the list cannot be read", async () => {
    const client = fixtureClient("<html><body>Not found</body></html>");

    await expect(runSpeedrunIngest(client, scratch.db, TODAY)).rejects.toThrow(
      /__NEXT_DATA__/,
    );
    expect(client.requested).toHaveLength(1);
  });

  it("throws when the list cannot be fetched", async () => {
    await expect(
      runSpeedrunIngest(fixtureClient(), scratch.db, TODAY),
    ).rejects.toThrow("companies answered 503");
  });
});

const report = (over: Partial<IngestReport> = {}): IngestReport => ({
  inserted: 0,
  updated: 0,
  rejected: 0,
  rejections: [],
  ...over,
});

/** A run of `slugs.length` discovered slugs, `parsed` of which became Profiles. Only the counts
 * matter to `speedrunRunFailure`, so the parsed Profiles are placeholders. */
function runOf(
  slugCount: number,
  parsed: number,
  written: IngestReport,
  failures: readonly SpeedrunPageFailure[] = [],
): SpeedrunRun {
  const slugs = Array.from(
    { length: slugCount },
    (_, index) => `company-${index}`,
  );

  return {
    slugs,
    batch: {
      profiles: Array.from({ length: parsed }, () => ({}) as ScrapedProfile),
      failures,
      fallthrough: { unmapped: new Map(), absent: 0 },
    },
    report: written,
  };
}

describe("speedrunRunFailure", () => {
  it("fails a run where the list parsed to zero slugs", () => {
    expect(speedrunRunFailure(runOf(0, 0, report()))).toContain(
      "parsed to zero slugs",
    );
  });

  it("fails a run where every picked page failed", () => {
    expect(speedrunRunFailure(runOf(2, 0, report()))).toContain(
      "Every one of the 2 speedrun company pages",
    );
  });

  it("fails a run that parsed pages but wrote nothing", () => {
    expect(speedrunRunFailure(runOf(2, 2, report({ rejected: 2 })))).toContain(
      "wrote no Profiles",
    );
  });

  it("passes a run where some pages failed and the rest were written", () => {
    expect(
      speedrunRunFailure(runOf(2, 1, report({ inserted: 1 }))),
    ).toBeUndefined();
  });

  it("passes a second run of the same pages, which only updates", () => {
    expect(
      speedrunRunFailure(runOf(2, 2, report({ updated: 2 }))),
    ).toBeUndefined();
  });
});

describe("summariseSpeedrunRun", () => {
  it("names every failed page by slug, and the field a rejected one stopped on", async () => {
    const client = fixtureClient();
    const batch = await fetchSpeedrunProfiles(
      client,
      ["abliteration", "gone"],
      TODAY,
    );

    const summary = summariseSpeedrunRun({
      slugs: ["abliteration", "gone"],
      batch,
      report: report({
        inserted: 1,
        rejections: [{ field: "website", reason: "Invalid URL", raw: null }],
      }),
    });

    expect(summary).toContain("Read 2 slugs from the speedrun companies list.");
    expect(summary).toContain("Parsed 1, failed 1.");
    expect(summary).toContain(
      `gone could not be fetched: ${speedrunCompanyUrl("gone")} answered 404`,
    );
    expect(summary).toContain("Wrote 1 new Profiles and updated 0.");
    expect(summary).toContain("rejected on website: Invalid URL");
  });

  it("names the raw labels that fell through, and how many Profiles stated no sector", () => {
    const run = runOf(2, 2, report({ inserted: 2 }));

    const summary = summariseSpeedrunRun({
      ...run,
      batch: {
        ...run.batch,
        fallthrough: { unmapped: new Map([["deep tech", 2]]), absent: 1 },
      },
    });

    expect(summary).toContain("sector fell through to other: deep tech (2)");
    expect(summary).toContain(
      "1 Profile stated no sector and were given other.",
    );
  });
});
