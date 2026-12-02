// @vitest-environment node
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { RETIRED_SOURCES } from "./retired-sources";

/**
 * Migration `0023_archive_companies` against a database holding the shapes the real Catalogue
 * holds the moment before it runs: lone Retired Source rows, a Retired Source's row beside a
 * live one, and live rows of their own. `db/testing/scratch-db.ts` cannot stand in for this —
 * it applies every migration to an empty database, so nothing of this migration's data half
 * ever happens there. The same reason `db/catalogue-migration.test.ts` exists.
 *
 * What the Acceptance Criteria ask of the backfill, and what this covers: a lone `show-hn` row
 * is archived; a lone `sec-form-d` row is archived; a `ycombinator` + `show-hn` pair archives
 * only the `show-hn` row; a lone live-Source row is not archived; and a second run is a no-op.
 *
 * See docs/adr/0031.
 */

const SHIM_PATH = fileURLToPath(
  new URL("./testing/supabase-shim.sql", import.meta.url),
);
const MIGRATIONS_FOLDER = fileURLToPath(
  new URL("./migrations", import.meta.url),
);
const MIGRATION = "0023_archive_companies.sql";

const PROVENANCE = JSON.stringify({
  name: "scraped",
  description: "scraped",
  sector: "scraped",
  stage: "scraped",
  website: null,
  location: null,
  founders: null,
  links: null,
});

type Row = {
  source: string;
  archived_reason: string | null;
  archived: boolean;
  archived_at: string | null;
};

let client: PGlite;
let migrationSql: string;
/** The one statement of it that writes rows, for the re-run test below. */
let backfill: string;
/** Every row by name, as the migration left it, keyed `name/source`. */
let after: Map<string, Row>;

async function apply(filename: string): Promise<void> {
  await client.exec(await readFile(`${MIGRATIONS_FOLDER}/${filename}`, "utf8"));
}

/** One Company Profile, in the shape the Catalogue holds just before 0023 runs. */
async function company(source: string, name: string): Promise<void> {
  await client.query(
    `insert into profiles (source, name, description, sector, stage, provenance)
     values ($1, $2, $3, 'fintech', 'seed', $4)`,
    [source, name, `${name}, found by ${source}.`, PROVENANCE],
  );
}

async function rows(): Promise<Map<string, Row>> {
  const { rows: read } = await client.query<Row & { name: string }>(
    `select name, source, archived_reason,
            archived_at is not null as archived,
            archived_at::text as archived_at
       from profiles`,
  );

  return new Map(read.map((row) => [`${row.name}/${row.source}`, row]));
}

beforeAll(async () => {
  client = new PGlite();
  await client.exec(await readFile(SHIM_PATH, "utf8"));
  migrationSql = await readFile(`${MIGRATIONS_FOLDER}/${MIGRATION}`, "utf8");

  const statements = migrationSql.split("--> statement-breakpoint");
  const written = statements.filter((statement) =>
    statement.includes("archived_reason = 'retired-source'"),
  );
  // Exactly one statement writes rows. If a later edit adds a second, this test is measuring
  // less than it says it is, so it fails here rather than passing quietly.
  expect(written).toHaveLength(1);
  backfill = written[0]!;

  // Every migration up to but not including this Ticket's, in order.
  const sqlFiles = (await readdir(MIGRATIONS_FOLDER))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const filename of sqlFiles.filter((name) => name < MIGRATION)) {
    await apply(filename);
  }

  await company("show-hn", "Lone Show HN");
  await company("sec-form-d", "Lone Form D");
  await company("ycombinator", "Lone Live");
  // One company two Sources found, one of them retired: the case docs/adr/0031 calls "the
  // company keeps its record and loses only the retired Source attribution". They are Siblings
  // by `company_id` — assigned by `assignCompanyIds` in the app, written here by hand, since a
  // migration test may not depend on TypeScript having run first.
  await company("ycombinator", "Paired");
  await company("show-hn", "Paired");
  await client.exec(
    `insert into companies (id) values (gen_random_uuid());
     update profiles set company_id = (select id from companies limit 1)
      where name = 'Paired';`,
  );

  await apply(MIGRATION);
  after = await rows();
}, 60_000);

afterAll(async () => {
  await client?.close();
});

describe("migration 0023_archive_companies", () => {
  it("archives a lone show-hn row, stating the reason", () => {
    expect(after.get("Lone Show HN/show-hn")).toMatchObject({
      archived: true,
      archived_reason: "retired-source",
    });
  });

  it("archives a lone sec-form-d row, stating the reason", () => {
    expect(after.get("Lone Form D/sec-form-d")).toMatchObject({
      archived: true,
      archived_reason: "retired-source",
    });
  });

  it("archives only the show-hn row of a ycombinator and show-hn pair", () => {
    expect(after.get("Paired/show-hn")).toMatchObject({
      archived: true,
      archived_reason: "retired-source",
    });
    expect(after.get("Paired/ycombinator")).toMatchObject({
      archived: false,
      archived_reason: null,
    });
  });

  it("leaves a lone live-Source row alone", () => {
    expect(after.get("Lone Live/ycombinator")).toMatchObject({
      archived: false,
      archived_reason: null,
    });
  });

  it("deletes nothing: every row it found is still there", () => {
    expect([...after.keys()].sort()).toEqual([
      "Lone Form D/sec-form-d",
      "Lone Live/ycombinator",
      "Lone Show HN/show-hn",
      "Paired/show-hn",
      "Paired/ycombinator",
    ]);
  });

  /**
   * The backfill run a second time. The migration as a whole is not re-runnable and is not
   * meant to be — `add column` is not `add column if not exists`, in this migration as in every
   * other here, and `drizzle-kit migrate` applies each one once (docs/adr/0014). What has to be
   * idempotent is the statement that writes rows, because that is the one a hand-run against a
   * database whose journal was lost, or a later Ticket reaching for the same rule, would repeat.
   *
   * Nothing changes: not the three already-archived rows' own `archived_at`, which would
   * otherwise move to the second run's clock, and not the two live rows.
   */
  it("changes nothing when its backfill runs a second time", async () => {
    await client.exec(backfill);

    expect(await rows()).toEqual(after);
  });

  /**
   * The slugs are written out in the migration because SQL cannot import TypeScript. This is
   * what keeps the two lists honest about each other: retiring a third Source is a change to
   * `RETIRED_SOURCES`, and it must not silently change what an applied migration is read as
   * having done.
   */
  it("names exactly the Retired Sources `RETIRED_SOURCES` lists", () => {
    const listed = /source IN \(([^)]*)\)/.exec(migrationSql)?.[1];
    expect(listed).toBeDefined();

    const slugs = [...(listed ?? "").matchAll(/'([^']+)'/g)].map(
      (match) => match[1],
    );
    expect(slugs.sort()).toEqual([...RETIRED_SOURCES].sort());
  });

  it("refuses an archived row with no reason, and a reason with no archiving", async () => {
    await expect(
      client.exec(
        "update profiles set archived_at = now() where name = 'Lone Live'",
      ),
    ).rejects.toThrow(/profiles_archived_reason_matches_archived_at/);

    await expect(
      client.exec(
        "update profiles set archived_reason = 'retired-source' where name = 'Lone Live'",
      ),
    ).rejects.toThrow(/profiles_archived_reason_matches_archived_at/);

    await expect(
      client.exec(
        "update profiles set archived_at = now(), archived_reason = 'because' where name = 'Lone Live'",
      ),
    ).rejects.toThrow(/profiles_archived_reason_matches_archived_at/);
  });
});
