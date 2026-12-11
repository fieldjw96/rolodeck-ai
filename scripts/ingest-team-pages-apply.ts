import { readFile } from "node:fs/promises";
import path from "node:path";

import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import { recordTeamPageResults } from "../db/team-pages";
import { describeFailure } from "../lib/ingest/driver-error";
import {
  applyTeamAnswers,
  summariseTeamPagesRun,
  teamPagesRunFailureReason,
  teamPagesWorkSchema,
} from "../lib/ingest/team-pages-run";
import { teamPagesDirectory } from "./team-pages-directory";

/**
 * Step three of the team-page enrichment: check the model's answers against the pages it was
 * given, and record the run. See docs/adr/0016 and `lib/ingest/team-pages-run.ts`.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run ingest:team-pages:apply
 *
 * Exits non-zero when every candidate taken failed to fetch, or when more than half of the
 * candidates whose site was read got no answer from the model at all. A run that read its
 * whole quota and updated nothing is not a failure: most early companies have no team page.
 * See `teamPagesRunFailureReason`.
 */
async function main(): Promise<void> {
  const directory = teamPagesDirectory();

  const { candidates: work } = teamPagesWorkSchema.parse(
    JSON.parse(await readFile(path.join(directory, "work.json"), "utf8")),
  );

  const answers = new Map<string, string>();
  for (const item of work) {
    if (item.outcome !== "read") {
      continue;
    }
    try {
      answers.set(
        item.profileId,
        await readFile(
          path.join(directory, "answers", `${item.profileId}.json`),
          "utf8",
        ),
      );
    } catch {
      // No answer is counted, as `unanswered`, by applyTeamAnswers.
    }
  }

  const { results, report } = applyTeamAnswers(work, answers);
  const { updated } = await recordTeamPageResults(await getIngestDb(), {
    results,
    at: new Date(),
  });

  console.log(summariseTeamPagesRun(report, updated));

  const failureReason = teamPagesRunFailureReason(report);
  if (failureReason !== null) {
    throw new Error(failureReason);
  }
}

main()
  .catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
