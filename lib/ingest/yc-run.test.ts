// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ArchiveReport, IngestReport } from "../../db/ingest";
import { profiles, swipes } from "../../db/schema";
import { createScratchDb, type ScratchDb } from "../../db/testing/scratch-db";
import { seedSiblings } from "../../db/testing/seed-profiles";
import { readCompanyFixtures, type CompanyFixture } from "../testing/fixtures";
import type { ScrapedProfile } from "./scraped-profile";
import type { YcClient } from "./yc-fetch";
import {
  fetchCompanyProfiles,
  persistYcProfiles,
  runYcIngest,
  summariseYcRun,
  YC_SOURCE,
  ycRunFailure,
  type YcPageFailure,
  type YcRun,
} from "./yc-run";
import type { YcCompanyEntry } from "./yc-sitemap";

/** A run that archived nothing, which is what most runs do. */
const NOTHING_ARCHIVED: ArchiveReport = { companies: 0, profiles: 0 };

const JACK = "11111111-1111-1111-1111-111111111111";
const TODAY = "2026-09-16";

/**
 * Four of the YC company pages already committed for `yc-company-page.test.ts`, served by a
 * client that stands in for the network. All four parse: `yc-lawdingo`'s stage is `not-stated`
 * for want of a team size (docs/adr/0015). `yc-dropbox`, the fifth, is deliberately not here: its
 * own page states `ycdc_status` `Public`, so it is a rejection rather than a Profile since
 * Ticket #385 — see `yc-company-page.test.ts`'s own `status` describe block for that fixture.
 */
const SLUGS = ["stripe", "razorpay", "buxfer", "lawdingo"];

let fixtures: CompanyFixture[];
let scratch: ScratchDb;

const pageUrl = (slug: string) =>
  `https://www.ycombinator.com/companies/${slug}`;

const entries = (slugs: readonly string[]): YcCompanyEntry[] =>
  slugs.map((slug) => ({ url: pageUrl(slug), slug, lastmod: TODAY }));

/** Answers with a fixture's bytes for its page, `sitemap` for the sitemap, and 404 for the rest. */
function fixtureClient(sitemap?: string): YcClient & { requested: string[] } {
  const requested: string[] = [];

  return {
    requested,
    get: async (url) => {
      requested.push(url);

      if (url === "https://www.ycombinator.com/companies/sitemap.xml") {
        if (sitemap === undefined) throw new Error(`${url} answered 503`);
        return sitemap;
      }

      const fixture = fixtures.find(
        (candidate) => pageUrl(candidate.slug.replace(/^yc-/, "")) === url,
      );

      if (fixture === undefined) {
        throw new Error(`${url} answered 404`);
      }

      return fixture.html;
    },
  };
}

const sitemapListing = (slugs: readonly string[]): string =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"> <url><loc>https://www.ycombinator.com/companies/industry/fintech</loc></url>${slugs
    .map(
      (slug) =>
        `<url><loc>${pageUrl(slug)}</loc><lastmod>${TODAY}</lastmod></url>`,
    )
    .join("")}</urlset>`;

beforeAll(async () => {
  fixtures = await readCompanyFixtures(SLUGS.map((slug) => `yc-${slug}`));
  scratch = await createScratchDb();
  await scratch.createUser(JACK);
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(swipes);
  await scratch.db.delete(profiles);
});

describe("fetchCompanyProfiles", () => {
  it("parses the pages that parse, and counts every other one with its URL, without stopping", async () => {
    const batch = await fetchCompanyProfiles(
      fixtureClient(),
      entries([...SLUGS, "gone"]),
      TODAY,
    );

    expect(batch.profiles.map((profile) => profile.input.name).sort()).toEqual([
      "Buxfer",
      "Lawdingo",
      "Razorpay",
      "Stripe",
    ]);
    expect(batch.failures).toEqual([
      {
        kind: "fetch",
        url: pageUrl("gone"),
        reason: `${pageUrl("gone")} answered 404`,
      },
    ]);
  });

  it("stamps each Profile with the page it came from, and stage as enriched", async () => {
    const batch = await fetchCompanyProfiles(
      fixtureClient(),
      entries(["stripe"]),
      TODAY,
    );
    const stripe = batch.profiles[0]!;

    expect(stripe.attribution.name).toEqual({
      sourceUrl: pageUrl("stripe"),
      capturedAt: TODAY,
      provenance: "scraped",
    });
    expect(stripe.attribution.stage).toEqual({
      sourceUrl: pageUrl("stripe"),
      capturedAt: TODAY,
      provenance: "enriched",
    });
  });
});

describe("persistYcProfiles, against a real database", () => {
  it("inserts the first time and updates the second, under the ycombinator Source", async () => {
    const batch = await fetchCompanyProfiles(
      fixtureClient(),
      entries(SLUGS),
      TODAY,
    );

    const first = await persistYcProfiles(scratch.db, batch.profiles);
    const second = await persistYcProfiles(scratch.db, batch.profiles);

    expect(first).toEqual({
      inserted: 4,
      updated: 0,
      rejected: 0,
      rejections: [],
    });
    expect(second).toEqual({
      inserted: 0,
      updated: 4,
      rejected: 0,
      rejections: [],
    });

    const rows = await scratch.db.select().from(profiles);

    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.source))).toEqual(
      new Set([YC_SOURCE]),
    );
    expect(rows.map((row) => row.provenance.stage)).toEqual([
      "enriched",
      "enriched",
      "enriched",
      "enriched",
    ]);
    expect(rows.find((row) => row.name === "Lawdingo")?.stage).toBe(
      "not-stated",
    );
  });

  it("stores each company's founders and links as the page states them, attributed scraped", async () => {
    const batch = await fetchCompanyProfiles(
      fixtureClient(),
      entries(SLUGS),
      TODAY,
    );

    await persistYcProfiles(scratch.db, batch.profiles);

    const rows = await scratch.db.select().from(profiles);
    const stripe = rows.find((row) => row.name === "Stripe");

    expect(stripe?.founders?.map((founder) => founder.name)).toEqual([
      "Patrick Collison",
      "John Collison",
    ]);
    expect(stripe?.links).toEqual({
      linkedin: "https://www.linkedin.com/company/stripe/",
      twitter: "https://twitter.com/stripe",
      github: "https://github.com/stripe",
    });
    expect(stripe?.provenance.founders).toBe("scraped");
    expect(stripe?.provenance.links).toBe("scraped");

    // Every company link Lawdingo's page carries is blank: null, with no provenance.
    const lawdingo = rows.find((row) => row.name === "Lawdingo");
    expect(lawdingo?.links).toBeNull();
    expect(lawdingo?.provenance.links).toBeNull();
  });

  it("replaces founders and links on re-ingest, rather than appending or merging", async () => {
    const batch = await fetchCompanyProfiles(
      fixtureClient(),
      entries(["stripe"]),
      TODAY,
    );
    const stripe = batch.profiles[0]!;

    await persistYcProfiles(scratch.db, batch.profiles);

    // The next run finds a page that states one founder, anew, and only a GitHub link.
    await persistYcProfiles(scratch.db, [
      {
        input: {
          ...stripe.input,
          founders: [{ name: "Patrick Collison", role: "CEO" }],
          links: { github: "https://github.com/stripe" },
        },
        attribution: stripe.attribution,
      },
    ]);

    const [row] = await scratch.db.select().from(profiles);

    expect(row?.founders).toEqual([{ name: "Patrick Collison", role: "CEO" }]);
    expect(row?.links).toEqual({ github: "https://github.com/stripe" });

    // And a run whose page stops stating either clears both, provenance with them.
    const silent = { ...stripe.input };
    delete silent.founders;
    delete silent.links;
    await persistYcProfiles(scratch.db, [
      {
        input: silent,
        attribution: { ...stripe.attribution, founders: null, links: null },
      },
    ]);

    const [cleared] = await scratch.db.select().from(profiles);

    expect(cleared?.founders).toBeNull();
    expect(cleared?.links).toBeNull();
    expect(cleared?.provenance.founders).toBeNull();
    expect(cleared?.provenance.links).toBeNull();
  });
});

describe("runYcIngest", () => {
  it("discovers from the sitemap, fetches only company pages, and writes what parsed", async () => {
    const client = fixtureClient(sitemapListing([...SLUGS, "gone"]));

    const run = await runYcIngest(client, scratch.db, TODAY);

    expect(client.requested[0]).toBe(
      "https://www.ycombinator.com/companies/sitemap.xml",
    );
    expect(client.requested.some((url) => url.includes("/industry/"))).toBe(
      false,
    );
    expect(run.selection.pages).toHaveLength(5);
    expect(run.report.inserted).toBe(4);
    expect(run.batch.failures).toHaveLength(1);
    expect(ycRunFailure(run)).toBeUndefined();

    const again = await runYcIngest(
      fixtureClient(sitemapListing([...SLUGS, "gone"])),
      scratch.db,
      TODAY,
    );

    expect(again.report).toMatchObject({ inserted: 0, updated: 4 });
  });

  /**
   * docs/adr/0031's second half, end to end against `yc-dropbox`'s committed capture, whose own
   * page states `ycdc_status` `Public`. Ticket #389 rejects that entry and writes nothing, which
   * still happens; what is new is that the Dropbox *already in the Catalogue* — written by a run
   * from before that rejection existed — is archived, Siblings included, and not deleted.
   */
  it("archives an already-stored company whose page now states an exit, Siblings included", async () => {
    const [dropbox] = await readCompanyFixtures(["yc-dropbox"]);
    if (dropbox === undefined) throw new Error("yc-dropbox fixture missing");

    const stored = await seedSiblings(scratch.db, {
      name: "Dropbox",
      sources: ["ycombinator", "pear"],
    });
    await scratch.db
      .insert(swipes)
      .values({ userId: JACK, profileId: stored[0]!, decision: "keep" });

    const client: YcClient & { requested: string[] } = {
      requested: [],
      get: async (url) => {
        if (url === "https://www.ycombinator.com/companies/sitemap.xml") {
          return sitemapListing(["dropbox"]);
        }
        if (url === pageUrl("dropbox")) return dropbox.html;
        throw new Error(`${url} answered 404`);
      },
    };

    const run = await runYcIngest(client, scratch.db, TODAY);

    expect(run.archived).toEqual({ companies: 1, profiles: 2 });
    // Nothing inserted: a company a Source states has exited is never written.
    expect(run.report).toMatchObject({ inserted: 0, updated: 0 });
    expect(summariseYcRun(run)).toContain("Archived 1 company");

    const rows = await scratch.db
      .select({
        source: profiles.source,
        reason: profiles.archivedReason,
      })
      .from(profiles);
    expect(rows.map((row) => row.reason)).toEqual([
      "source-stated-exit",
      "source-stated-exit",
    ]);
    expect(rows.map((row) => row.source).sort()).toEqual([
      "pear",
      "ycombinator",
    ]);

    // And the Keep is untouched: phase 1 deletes nothing.
    const kept = await scratch.db.select({ id: swipes.profileId }).from(swipes);
    expect(kept).toEqual([{ id: stored[0] }]);
  });

  it("throws, before fetching any company page, when the sitemap cannot be read", async () => {
    const client = fixtureClient("<html><body>Not found</body></html>");

    await expect(runYcIngest(client, scratch.db, TODAY)).rejects.toThrow(
      "YC sitemap changed shape at urlset",
    );
    expect(client.requested).toHaveLength(1);
  });

  it("throws when the sitemap cannot be fetched", async () => {
    await expect(
      runYcIngest(fixtureClient(), scratch.db, TODAY),
    ).rejects.toThrow("sitemap.xml answered 503");
  });
});

const report = (over: Partial<IngestReport> = {}): IngestReport => ({
  inserted: 0,
  updated: 0,
  rejected: 0,
  rejections: [],
  ...over,
});

/**
 * A run of `pages` picked pages, `parsed` of which became Profiles. Only the counts matter to
 * `ycRunFailure`, so the parsed Profiles are placeholders. `failures` stands in for the rest,
 * defaulting to none; a test about *why* a page failed passes its own.
 */
function runOf(
  pages: number,
  parsed: number,
  written: IngestReport,
  failures: readonly YcPageFailure[] = [],
): YcRun {
  const picked = entries(
    Array.from({ length: pages }, (_, index) => `company-${index}`),
  );

  return {
    sitemap: { companies: picked, excluded: 0, unusableLastmod: [] },
    selection: {
      pages: picked,
      recent: 0,
      recentOverflow: 0,
      recentSince: "2026-09-15",
      rotationStart: 0,
    },
    batch: {
      profiles: Array.from({ length: parsed }, () => ({}) as ScrapedProfile),
      failures,
      fallthrough: { unmapped: new Map(), absent: 0 },
    },
    report: written,
    archived: NOTHING_ARCHIVED,
  };
}

const statusFailure = (slug: string, status: string): YcPageFailure => ({
  kind: "parse",
  url: pageUrl(slug),
  field: "status",
  reason: `"${slug}" states status "${status}", not Active`,
});

describe("ycRunFailure", () => {
  it("fails a run where every page picked failed, saying so", () => {
    expect(ycRunFailure(runOf(2, 0, report()))).toContain(
      "Every one of the 2 YC company pages",
    );
  });

  it("fails a run that parsed pages but wrote nothing", () => {
    expect(ycRunFailure(runOf(2, 2, report({ rejected: 2 })))).toContain(
      "wrote no Profiles",
    );
  });

  it("passes a run where some pages failed and the rest were written", () => {
    expect(ycRunFailure(runOf(2, 1, report({ inserted: 1 })))).toBeUndefined();
  });

  it("passes a second run of the same pages, which only updates", () => {
    expect(ycRunFailure(runOf(2, 2, report({ updated: 2 })))).toBeUndefined();
  });

  it("passes a run where every picked page failed only because its own page states an exit status", () => {
    const failures = [
      statusFailure("acquired-co", "Acquired"),
      statusFailure("public-co", "Public"),
    ];

    expect(ycRunFailure(runOf(2, 0, report(), failures))).toBeUndefined();
  });

  it("fails a run where every picked page failed for a mix of reasons, status among them", () => {
    const failures: YcPageFailure[] = [
      statusFailure("acquired-co", "Acquired"),
      { kind: "fetch", url: pageUrl("down"), reason: "503" },
    ];

    expect(ycRunFailure(runOf(2, 0, report(), failures))).toContain(
      "Every one of the 2 YC company pages",
    );
  });
});

describe("summariseYcRun", () => {
  it("names every failed page by URL, and the field a rejected one stopped on", async () => {
    // No committed fixture fails to parse any longer, so a page missing `name` — the one field
    // the payload schema still requires unconditionally — stands in for the parse-failure case.
    const brokenPage = `<div data-page="${JSON.stringify({
      props: { company: { tags: ["Fintech"], team_size: 10 } },
    }).replace(/"/g, "&quot;")}"></div>`;

    const client: YcClient = {
      get: async (url) => {
        if (url === pageUrl("stripe")) {
          const stripe = fixtures.find((f) => f.slug === "yc-stripe");
          if (stripe === undefined)
            throw new Error("yc-stripe fixture missing");
          return stripe.html;
        }
        if (url === pageUrl("broken")) return brokenPage;
        throw new Error(`${url} answered 404`);
      },
    };

    const batch = await fetchCompanyProfiles(
      client,
      entries(["stripe", "broken", "gone"]),
      TODAY,
    );

    const summary = summariseYcRun({
      sitemap: {
        companies: entries(["stripe", "broken", "gone"]),
        excluded: 110,
        unusableLastmod: [pageUrl("gone")],
      },
      selection: {
        pages: entries(["stripe", "broken", "gone"]),
        recent: 1,
        recentOverflow: 0,
        recentSince: "2026-09-15",
        rotationStart: 42,
      },
      batch,
      report: report({
        inserted: 1,
        rejections: [{ field: "website", reason: "Invalid URL", raw: null }],
      }),
      archived: NOTHING_ARCHIVED,
    });

    expect(summary).toContain(
      "Read 113 sitemap entries: 3 company pages, 110 not.",
    );
    expect(summary).toContain("1 company pages had no usable lastmod");
    expect(summary).toContain(
      "Picked 3 pages: 1 changed since 2026-09-15, 2 from the rotation starting at #42",
    );
    expect(summary).toContain("Parsed 1, failed 2.");
    expect(summary).toContain(
      `${pageUrl("broken")} rejected on props.company.name:`,
    );
    expect(summary).toContain(
      `${pageUrl("gone")} could not be fetched: ${pageUrl("gone")} answered 404`,
    );
    expect(summary).toContain("Wrote 1 new Profiles and updated 0.");
    expect(summary).toContain("rejected on website: Invalid URL");
    expect(summary).not.toContain("than the recent lane holds");
  });

  it("names a status rejection by URL, company and stated status, against yc-dropbox's committed capture", async () => {
    const [dropbox] = await readCompanyFixtures(["yc-dropbox"]);
    if (dropbox === undefined) throw new Error("yc-dropbox fixture missing");

    const client: YcClient = {
      get: async (url) => {
        if (url === pageUrl("dropbox")) return dropbox.html;
        throw new Error(`${url} answered 404`);
      },
    };

    const batch = await fetchCompanyProfiles(
      client,
      entries(["dropbox"]),
      TODAY,
    );

    const statusFailure = batch.failures.find(
      (failure) => failure.kind === "parse" && failure.field === "status",
    );
    if (statusFailure === undefined || statusFailure.kind !== "parse") {
      throw new Error("yc-dropbox, as captured, did not fail on status");
    }

    const summary = summariseYcRun({
      sitemap: {
        companies: entries(["dropbox"]),
        excluded: 0,
        unusableLastmod: [],
      },
      selection: {
        pages: entries(["dropbox"]),
        recent: 0,
        recentOverflow: 0,
        recentSince: TODAY,
        rotationStart: 0,
      },
      batch,
      // Dropbox is not in this Catalogue, so there was nothing to archive — the run states the
      // exit as a rejection and stops there, which is Ticket #389's rule unchanged.
      archived: NOTHING_ARCHIVED,
      report: report(),
    });

    expect(statusFailure.reason).toContain("Dropbox");
    expect(statusFailure.reason).toContain("Public");
    expect(summary).toContain(
      `${pageUrl("dropbox")} rejected on status: ${statusFailure.reason}`,
    );
  });

  it("says how many recently changed pages did not fit the recent lane", () => {
    const run = runOf(2, 2, report({ inserted: 2 }));

    expect(
      summariseYcRun({
        ...run,
        selection: { ...run.selection, recent: 2, recentOverflow: 1998 },
      }),
    ).toContain(
      "1998 more pages changed since 2026-09-15 than the recent lane holds; the rotation reaches them.",
    );
  });

  it("names the raw labels that fell through, and how many Profiles stated no sector", () => {
    const run = runOf(2, 2, report({ inserted: 2 }));

    const summary = summariseYcRun({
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
