import { writeFile } from "node:fs/promises";

import { readCatalogueCompanies } from "../db/company-identity";
import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import {
  buildDuplicatesReport,
  formatDuplicatesReport,
  parseDuplicatesArgs,
} from "../lib/ingest/duplicates-report";
import { describeFailure } from "../lib/ingest/driver-error";
import { readOnly } from "../lib/ingest/measure-profile-duplicates";

/**
 * The operator entry point for the duplicates report: what docs/adr/0028's identity rules did to
 * the Catalogue, and the pairs they refused to decide.
 *
 * Read-only, and in fact rather than by intention: it connects as `rolodeck_ingest`
 * (docs/adr/0013) and reads `profiles` inside a transaction Postgres itself holds read-only, so
 * a future edit that tried to write fails loudly instead of mutating production. The one thing
 * it writes anywhere is the file `--json` names.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run report:duplicates
 *     ROLODECK_INGEST_DATABASE_URL=... npm run report:duplicates -- --json duplicates.json
 *
 * On demand only. It makes no network calls. See the "Company identity" section of
 * `docs/ingest.md`.
 */
async function main(): Promise<void> {
  const { jsonPath } = parseDuplicatesArgs(process.argv.slice(2));

  const db = await getIngestDb();
  const report = await readOnly(db, async (tx) => {
    const { rows, resolution } = await readCatalogueCompanies(tx);
    return buildDuplicatesReport(rows, resolution);
  });

  console.log(formatDuplicatesReport(report));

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
