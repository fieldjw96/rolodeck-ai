// @vitest-environment node
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Exercises migration `0019_area_is_a_choice` against a database that already holds the free
 * text `user_profiles.area` used to accept — the situation the real project is in the moment
 * before this migration runs there. `db/testing/scratch-db.ts` cannot stand in for this: it
 * applies every migration to an empty database, so `user_profiles_area_is_controlled` is in
 * place before any row exists and a row this migration has to rewrite is unwritable there.
 *
 * The same shape as `db/user-profile-backfill.test.ts`, for the same reason.
 */

const SHIM_PATH = fileURLToPath(
  new URL("./testing/supabase-shim.sql", import.meta.url),
);
const MIGRATIONS_FOLDER = fileURLToPath(
  new URL("./migrations", import.meta.url),
);

const AREA_MIGRATION = "0019_area_is_a_choice.sql";

const CONSTRAINT = "user_profiles_area_is_controlled";

/**
 * One account per spelling `area` could hold, and what this migration must leave it as. The
 * three Bay Area spellings are the ones `citiesInArea` used to case-fold and trim into the same
 * answer; the three after them are what a free-text box let through and the Diary then read as
 * "filter by nothing". `''` is among them: it was a second spelling of "stated nothing".
 */
const ACCOUNTS: { id: string; before: string | null; after: string | null }[] =
  [
    {
      id: "11111111-1111-1111-1111-111111111111",
      before: "Bay Area",
      after: "Bay Area",
    },
    {
      id: "22222222-2222-2222-2222-222222222222",
      before: " bay area ",
      after: "Bay Area",
    },
    {
      id: "33333333-3333-3333-3333-333333333333",
      before: "BAY AREA",
      after: "Bay Area",
    },
    {
      id: "44444444-4444-4444-4444-444444444444",
      before: "San Francisco",
      after: null,
    },
    { id: "55555555-5555-5555-5555-555555555555", before: "SF", after: null },
    { id: "66666666-6666-6666-6666-666666666666", before: "", after: null },
    { id: "77777777-7777-7777-7777-777777777777", before: null, after: null },
  ];

/** The same preferences on every row, so a change to one of them is this migration's doing. */
const SECTORS = ["ai-ml", "fintech"];
const STAGES = ["seed"];
const EXCLUDED_SECTORS = ["security"];

type ProfileRow = {
  userId: string;
  area: string | null;
  sectors: string[];
  stages: string[];
  excludedSectors: string[];
};

async function apply(client: PGlite, filename: string): Promise<void> {
  await client.exec(await readFile(`${MIGRATIONS_FOLDER}/${filename}`, "utf8"));
}

async function profileRows(client: PGlite): Promise<ProfileRow[]> {
  const { rows } = await client.query<{
    user_id: string;
    area: string | null;
    sectors: string[];
    stages: string[];
    excluded_sectors: string[];
  }>(
    'select user_id, area, sectors, stages, excluded_sectors from "user_profiles" order by user_id',
  );

  return rows.map((row) => ({
    userId: row.user_id,
    area: row.area,
    sectors: row.sectors,
    stages: row.stages,
    excludedSectors: row.excluded_sectors,
  }));
}

describe("migration 0019_area_is_a_choice", () => {
  let client: PGlite;

  beforeAll(async () => {
    client = new PGlite();
    await client.exec(await readFile(SHIM_PATH, "utf8"));

    // Every migration up to but not including this Ticket's, in order — the real project's
    // shape the moment before this one runs there.
    const earlier = (await readdir(MIGRATIONS_FOLDER))
      .filter((name) => name.endsWith(".sql") && name < AREA_MIGRATION)
      .sort();
    for (const filename of earlier) {
      await apply(client, filename);
    }

    for (const account of ACCOUNTS) {
      await client.query("insert into auth.users (id) values ($1)", [
        account.id,
      ]);
      await client.query(
        `insert into "user_profiles" ("user_id", "sectors", "stages", "area", "excluded_sectors")
         values ($1, $2, $3, $4, $5)`,
        [account.id, SECTORS, STAGES, account.before, EXCLUDED_SECTORS],
      );
    }

    await apply(client, AREA_MIGRATION);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
  });

  it("leaves every area as a choice the app can honour, or as nothing stated", async () => {
    const rows = await profileRows(client);

    expect(rows.map((row) => row.area)).toEqual(
      ACCOUNTS.map((account) => account.after),
    );
  });

  it("changes nothing but area: sectors, stages and exclusions survive on every row", async () => {
    const rows = await profileRows(client);

    expect(rows).toHaveLength(ACCOUNTS.length);
    for (const row of rows) {
      expect(row.sectors).toEqual(SECTORS);
      expect(row.stages).toEqual(STAGES);
      expect(row.excludedSectors).toEqual(EXCLUDED_SECTORS);
    }
  });

  it("refuses an area off the list from then on, naming the constraint", async () => {
    const newcomer = "88888888-8888-8888-8888-888888888888";
    await client.query("insert into auth.users (id) values ($1)", [newcomer]);

    await expect(
      client.query(
        `insert into "user_profiles" ("user_id", "area") values ($1, $2)`,
        [newcomer, "New York"],
      ),
    ).rejects.toThrow(CONSTRAINT);
  });
});
