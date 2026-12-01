import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import { describeFailure } from "../lib/ingest/driver-error";
import { createJobBoardClient } from "../lib/ingest/job-board-fetch";
import {
  openingsRunFailed,
  OPENINGS_PER_RUN,
  readOpenRoles,
  summariseOpeningsRun,
} from "../lib/ingest/openings-run";
import { createTeamSiteClient } from "../lib/ingest/team-page-fetch";

/**
 * The operator entry point for Open roles. Everything worth testing lives in
 * `lib/ingest/openings-run.ts` and `db/openings.ts`; this file is environment in, stdout out,
 * and an exit code. See docs/adr/0029 and docs/ingest.md's "Open roles".
 *
 * On demand only, like every ingest script: it reads up to `OPENINGS_PER_RUN` companies' own
 * sites and their boards, and writes real rows as the ingest role, none of which belongs in
 * `npm test` or CI.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run ingest:openings
 *
 * One credential and no other environment. Open roles are Catalogue, so there is no User for it
 * to be told about.
 *
 * Exits non-zero only when it asked for boards and every one of those requests failed. A run
 * that found no board links at all is a success: per the Ticket's own measurement, most
 * companies link none, and a day of them is not a broken parser.
 */
async function main(): Promise<void> {
  const report = await readOpenRoles(await getIngestDb(), {
    site: createTeamSiteClient(),
    boards: createJobBoardClient(),
    limit: OPENINGS_PER_RUN,
  });

  console.log(summariseOpeningsRun(report));

  if (openingsRunFailed(report)) {
    throw new Error(
      "Every board request failed. See the failures above, named by company.",
    );
  }
}

main()
  .catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
