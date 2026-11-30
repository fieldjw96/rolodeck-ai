import { writeFile } from "node:fs/promises";

import { readCoverageReport } from "../db/coverage";
import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import { parseCoverageArgs } from "../lib/coverage/options";
import { formatCoverageMarkdown } from "../lib/coverage/report";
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
    // query's own message is the SQL it already knew, and the reason it failed is on the cause.
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
