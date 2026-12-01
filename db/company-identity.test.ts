// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { assignCompanyIds, readCatalogueCompanies } from "./company-identity";
import { readDeckPage, readKeptProfiles, recordSwipe } from "./deck";
import { persistProfiles } from "./ingest";
import { asUser } from "./rls";
import { companies, profiles, swipes } from "./schema";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";
import { SEEDED_PROVENANCE, seedSiblings } from "./testing/seed-profiles";

/**
 * `assignCompanyIds` against a real Postgres: the identity rules themselves are tested as a pure
 * function in `lib/ingest/company-identity.test.ts`, and what is under test here is the half
 * that writes their answer — the `companies` rows, the `company_id` on every Company Profile,
 * and the idempotence that keeps an ingest run from churning the column. See docs/adr/0028.
 */

const JACK = "11111111-1111-1111-1111-111111111111";

let scratch: ScratchDb;

/** One Company Profile, written straight to the table with no `company_id`. */
async function profile({
  source,
  name,
  website = null,
  location = null,
}: {
  source: string;
  name: string;
  website?: string | null;
  location?: string | null;
}): Promise<string> {
  const [row] = await scratch.db
    .insert(profiles)
    .values({
      source,
      name,
      description: `${name}, as ${source} stated it.`,
      sector: "ai-ml",
      stage: "seed",
      website,
      location,
      provenance: {
        ...SEEDED_PROVENANCE,
        website: website === null ? null : "scraped",
        location: location === null ? null : "scraped",
      },
    })
    .returning({ id: profiles.id });

  return row!.id;
}

const companyIdOf = async (id: string): Promise<string | null> => {
  const rows = await readCatalogueCompanies(scratch.db);
  return rows.rows.find((row) => row.id === id)?.companyId ?? null;
};

beforeAll(async () => {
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
  await scratch.db.delete(companies);
});

describe("assigning a Company to every Company Profile", () => {
  it("gives the rows one website host identifies one company_id", async () => {
    const yc = await profile({
      source: "ycombinator",
      name: "Cambio",
      website: "https://cambio.ai",
      location: "San Francisco, CA",
    });
    const pear = await profile({
      source: "pear",
      name: "Cambio AI",
      website: "https://cambio.ai/",
    });

    const assigned = await assignCompanyIds(scratch.db);

    expect(assigned).toEqual({ groups: 1, created: 1, updated: 2 });
    expect(await companyIdOf(yc)).toBe(await companyIdOf(pear));
    expect(await companyIdOf(yc)).not.toBeNull();
  });

  it("gives two namesakes at two hosts two company_ids", async () => {
    const health = await profile({
      source: "ycombinator",
      name: "Camber",
      website: "https://camber.health",
      location: "New York, NY",
    });
    const cloud = await profile({
      source: "pear",
      name: "Camber",
      website: "https://cambercloud.com",
    });

    await assignCompanyIds(scratch.db);

    expect(await companyIdOf(health)).not.toBe(await companyIdOf(cloud));
    const rows = await scratch.db.select().from(companies);
    expect(rows).toHaveLength(2);
  });

  it("changes nothing on a second run", async () => {
    await profile({
      source: "ycombinator",
      name: "Cambio",
      website: "https://cambio.ai",
    });
    await profile({
      source: "pear",
      name: "Cambio AI",
      website: "https://cambio.ai/",
    });
    await profile({ source: "a16z-speedrun", name: "Sprocket" });

    const first = await assignCompanyIds(scratch.db);
    const second = await assignCompanyIds(scratch.db);

    expect(first.updated).toBe(3);
    expect(second).toEqual({ groups: 2, created: 0, updated: 0 });
    expect(await scratch.db.select().from(companies)).toHaveLength(2);
  });

  it("keeps the company_id most of a group already holds when it grows", async () => {
    const yc = await profile({
      source: "ycombinator",
      name: "Cambio",
      website: "https://cambio.ai",
    });
    const pear = await profile({
      source: "pear",
      name: "Cambio AI",
      website: "https://cambio.ai/",
    });
    await assignCompanyIds(scratch.db);
    const settled = await companyIdOf(yc);

    // A third Source finds the same company. The two rows already agree, so the newcomer joins
    // their Company rather than all three being given a new one.
    const afore = await profile({
      source: "afore",
      name: "Cambio",
      website: "https://www.cambio.ai/about",
    });
    const again = await assignCompanyIds(scratch.db);

    expect(again).toEqual({ groups: 1, created: 0, updated: 1 });
    expect(await companyIdOf(afore)).toBe(settled);
    expect(await companyIdOf(pear)).toBe(settled);
  });

  it("gives a row nothing joins a Company of its own", async () => {
    const alone = await profile({ source: "ycombinator", name: "Sprocket" });

    await assignCompanyIds(scratch.db);

    expect(await companyIdOf(alone)).not.toBeNull();
  });
});

describe("the write path", () => {
  it("assigns a Company to every Profile it writes, as the ingest role", async () => {
    await scratch.as("rolodeck_ingest");
    const report = await persistProfiles(scratch.db, {
      source: "pear",
      candidates: [
        {
          input: {
            name: "Prohost AI",
            description: "Property management, automated.",
            sector: "vertical-saas",
            stage: "seed",
            website: "https://prohost.ai",
          },
          provenance: {
            name: "scraped",
            description: "scraped",
            sector: "enriched",
            stage: "enriched",
            website: "scraped",
            location: null,
            founders: null,
            links: null,
          },
        },
      ],
    });
    await scratch.reset();

    expect(report.inserted).toBe(1);

    const [written] = await scratch.db
      .select({ id: profiles.id, companyId: profiles.companyId })
      .from(profiles);
    expect(written?.companyId).not.toBeNull();
  });

  it("reaches back and joins a Profile another Source wrote first", async () => {
    const yc = await profile({
      source: "ycombinator",
      name: "ProhostAI",
      website: "https://www.prohost.ai",
    });
    await assignCompanyIds(scratch.db);

    await scratch.as("rolodeck_ingest");
    await persistProfiles(scratch.db, {
      source: "pear",
      candidates: [
        {
          input: {
            name: "Prohost AI",
            description: "Property management, automated.",
            sector: "vertical-saas",
            stage: "seed",
            website: "https://prohost.ai",
          },
          provenance: {
            name: "scraped",
            description: "scraped",
            sector: "enriched",
            stage: "enriched",
            website: "scraped",
            location: null,
            founders: null,
            links: null,
          },
        },
      ],
    });
    await scratch.reset();

    const rows = await scratch.db
      .select({ id: profiles.id, companyId: profiles.companyId })
      .from(profiles);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.companyId).toBe(rows[1]?.companyId);
    expect(await companyIdOf(yc)).toBe(rows[0]?.companyId);
  });
});

describe("the Sources on the card", () => {
  it("names every Source that found the company, sorted, on the dealt card", async () => {
    await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: ["ycombinator", "pear", "angelpad"],
    });

    const page = await asUser(scratch.db, JACK, (tx) =>
      readDeckPage(tx, { userId: JACK, limit: 10 }),
    );

    expect(page.profiles).toHaveLength(1);
    expect(page.profiles[0]?.sources).toEqual([
      "angelpad",
      "pear",
      "ycombinator",
    ]);
  });

  it("names them on the Watchlist too, for the row the Keep was recorded against", async () => {
    const [, pear] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: ["ycombinator", "pear"],
    });

    await asUser(scratch.db, JACK, (tx) =>
      recordSwipe(tx, { userId: JACK, profileId: pear!, decision: "keep" }),
    );

    const kept = await asUser(scratch.db, JACK, (tx) =>
      readKeptProfiles(tx, JACK),
    );

    expect(kept).toHaveLength(1);
    expect(kept[0]?.sources).toEqual(["pear", "ycombinator"]);
  });

  it("names the one Source of a company only one found", async () => {
    await profile({ source: "ycombinator", name: "Sprocket" });
    await assignCompanyIds(scratch.db);

    const page = await asUser(scratch.db, JACK, (tx) =>
      readDeckPage(tx, { userId: JACK, limit: 10 }),
    );

    expect(page.profiles[0]?.sources).toEqual(["ycombinator"]);
  });

  it("names its own Source for a row the assignment has not reached", async () => {
    await profile({ source: "ycombinator", name: "Sprocket" });

    const page = await asUser(scratch.db, JACK, (tx) =>
      readDeckPage(tx, { userId: JACK, limit: 10 }),
    );

    expect(page.profiles[0]?.sources).toEqual(["ycombinator"]);
  });
});
