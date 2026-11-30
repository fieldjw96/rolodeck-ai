import { writeFile } from "node:fs/promises";

import { readCoverageReport } from "../db/coverage";
import {
  COVERAGE_PERSONA_IDS,
  COVERAGE_PERSONAS,
  coveragePersona,
  type CoveragePersona,
} from "../lib/coverage/personas";
import { formatCoverageMarkdown } from "../lib/coverage/report";
import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import { describeFailure } from "../lib/ingest/driver-error";

/**
 * The operator entry point for the Deck coverage report. Read-only: it connects as
 * `rolodeck_ingest` (docs/adr/0013), runs every query in a transaction Postgres holds read-only,
 * and reads only the four Catalogue tables that role can reach — so it cannot touch, or even
 * see, anything a User owns.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run report:coverage
 *     ROLODECK_INGEST_DATABASE_URL=... npm run report:coverage -- --json coverage-report.json
 *     ROLODECK_INGEST_DATABASE_URL=... npm run report:coverage -- --persona devtools-infra
 *
 * On demand only. It makes no writes and no network calls. See `docs/coverage.md`.
 */

type Options = {
  readonly personas: readonly CoveragePersona[];
  readonly jsonPath: string | null;
};

/**
 * The flags, refused by name rather than ignored: a typo in `--persona` that silently reported
 * all four would be a number nobody could interpret. Thrown rather than returned, because every
 * failure this script has — a bad flag, a refused connection — exits the same way.
 */
export function parseCoverageArgs(argv: readonly string[]): Options {
  let personas: readonly CoveragePersona[] = COVERAGE_PERSONAS;
  let jsonPath: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];

    if (flag === "--json") {
      if (value === undefined) {
        throw new Error("--json needs a path to write the report to");
      }
      jsonPath = value;
      index += 1;
    } else if (flag === "--persona") {
      if (value === undefined) {
        throw new Error(
          `--persona needs one of: ${COVERAGE_PERSONA_IDS.join(", ")}`,
        );
      }
      const persona = coveragePersona(value);
      if (persona === undefined) {
        throw new Error(
          `--persona ${value} is not a persona; valid ids are: ${COVERAGE_PERSONA_IDS.join(", ")}`,
        );
      }
      personas = [persona];
      index += 1;
    } else {
      throw new Error(
        `${flag} is not an option this report takes; it takes --json <path> and --persona <id>`,
      );
    }
  }

  return { personas, jsonPath };
}

async function main(): Promise<void> {
  const { personas, jsonPath } = parseCoverageArgs(process.argv.slice(2));

  const db = await getIngestDb();
  const report = await readCoverageReport(db, { personas });

  console.log(formatCoverageMarkdown(report));

  if (jsonPath !== null) {
    await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
}

main()
  .catch((error: unknown) => {
    // `describeFailure` for the reason `scripts/measure-profile-duplicates.ts` gives: a failed
    // query's own message is the SQL, and the reason it failed is on the cause.
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
