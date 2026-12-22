import { appendFile, readFile } from "node:fs/promises";

import {
  formatModelResultLine,
  parseModelResult,
} from "../lib/ingest/model-result";

/**
 * How many model passes `.github/workflows/ingest-team-pages.yml` can run: the first pass,
 * plus at most two retries while the answer count is still zero. See Ticket #548.
 */
const MAX_PASSES = 3;

async function readExecutionFile(
  file: string | undefined,
): Promise<string | undefined> {
  if (file === undefined || file === "") {
    return undefined;
  }
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Logs why the team-page model step stopped, for every pass that ran. See Tickets #493 /
 * #533 / #548 and `lib/ingest/model-result.ts`.
 *
 *     MODEL_EXECUTION_FILE_1=... MODEL_ANSWER_COUNT_1=... \
 *     MODEL_EXECUTION_FILE_2=... MODEL_ANSWER_COUNT_2=... \
 *     MODEL_EXECUTION_FILE_3=... MODEL_ANSWER_COUNT_3=... \
 *     npm run ingest:team-pages:log-model-result
 *
 * `MODEL_ANSWER_COUNT_<pass>` marks whether that pass ran at all: the workflow leaves it unset
 * for a pass it skipped (the previous pass already wrote an answer, or there were no pages to
 * read), so this never invents a pass that did not happen. For a pass that did run, the line
 * is labelled `pass=<n>` so a first pass that stopped early is still visible after a retry.
 * Prints counts always; when a pass's answer count is zero, also prints presence/length/signals
 * from its final reply and its tool-call counts (never the reply text, a tool's input or
 * output, a prompt, a page, a company name or a profile id).
 *
 * Never throws and never sets a non-zero exit code: the workflow step this runs in is
 * `continue-on-error: true` already, but a logging step must not be able to fail the run on
 * its own account either way.
 */
async function main(): Promise<void> {
  const lines: string[] = [];

  for (let pass = 1; pass <= MAX_PASSES; pass += 1) {
    const countEnv = process.env[`MODEL_ANSWER_COUNT_${pass}`];
    if (countEnv === undefined || countEnv === "") {
      continue;
    }

    const raw = await readExecutionFile(
      process.env[`MODEL_EXECUTION_FILE_${pass}`],
    );
    const line = formatModelResultLine(parseModelResult(raw), Number(countEnv));
    lines.push(
      line
        .split("\n")
        .map((part) => `pass=${pass} ${part}`)
        .join("\n"),
    );
  }

  const output =
    lines.length > 0 ? lines.join("\n") : "model result unavailable";
  console.log(output);

  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile !== undefined && summaryFile !== "") {
    await appendFile(summaryFile, `${output}\n`);
  }
}

main().catch((error: unknown) => {
  console.error("Logging the model's result failed:", error);
});
