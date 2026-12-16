import { appendFile, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  formatModelResultLine,
  parseModelResult,
} from "../lib/ingest/model-result";
import { teamPagesDirectory } from "./team-pages-directory";

/**
 * Logs why the team-page model step stopped, counts only. See Ticket #493 and
 * `lib/ingest/model-result.ts`.
 *
 *     MODEL_EXECUTION_FILE=... npm run ingest:team-pages:log-model-result
 *
 * Never throws and never sets a non-zero exit code: the workflow step this runs in is
 * `continue-on-error: true` already, but a logging step must not be able to fail the run on
 * its own account either way.
 */
async function main(): Promise<void> {
  const file = process.env.MODEL_EXECUTION_FILE;
  let raw: string | undefined;
  if (file !== undefined && file !== "") {
    try {
      raw = await readFile(file, "utf8");
    } catch {
      raw = undefined;
    }
  }

  let answerCount = 0;
  try {
    const answersDir = path.join(teamPagesDirectory(), "answers");
    answerCount = (await readdir(answersDir)).filter((name) =>
      name.endsWith(".json"),
    ).length;
  } catch {
    answerCount = 0;
  }

  const line = formatModelResultLine(parseModelResult(raw), answerCount);
  console.log(line);

  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile !== undefined && summaryFile !== "") {
    await appendFile(summaryFile, `${line}\n`);
  }
}

main().catch((error: unknown) => {
  console.error("Logging the model's result failed:", error);
});
