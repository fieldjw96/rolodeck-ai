/**
 * The cloud backup build, as `.github/workflows/cloud-foreman-build.yml` invokes it.
 *
 * Ticket #496. The laptop supervisor (`fieldjw96/foreman`) claims a `status:ready` Ticket within
 * about five minutes of seeing it. When the laptop is off, nothing does, and the queue waits for
 * somebody to notice. This is the backup: on a schedule, it looks for a Ticket that has carried
 * `status:ready` for twenty minutes, claims it with the same label transition the laptop uses,
 * and hands it to `anthropics/claude-code-action` to build. Afterwards it settles the Ticket the
 * way the laptop settles a Run, so the Ticket's history reads the same whichever host built it.
 *
 * Two commands, one per step of that workflow:
 *
 *     npm run foreman:cloud-build -- pick      # choose, claim, verify the claim, emit outputs
 *     npm run foreman:cloud-build -- settle    # status:review, or a failure marker and a retry
 *
 * This file is the edge: environment in, `gh` out, step outputs back. Every rule it applies lives
 * in `lib/foreman/`, tested offline, because a supervisor whose decisions can only be observed by
 * letting it loose on the real queue is one nobody can change with any confidence.
 */

import { appendFileSync, readFileSync, statSync } from "node:fs";

import { z } from "zod";

import { pickAndClaim, settle } from "../lib/foreman/cloud-build";
import { ghHost } from "../lib/foreman/gh";
import { OUTPUT_DELIMITER, formatOutputs } from "../lib/foreman/outputs";
import { parseEnv } from "../lib/env/parse-env";

const nonEmpty = z.string().trim().min(1);

const isoDate = nonEmpty
  .refine((value) => !Number.isNaN(new Date(value).getTime()), {
    message: "must be a timestamp Date can parse",
  })
  .transform((value) => new Date(value));

const pickEnvSchema = z.object({
  GITHUB_REPOSITORY: nonEmpty,
  /** The branch a Run branches from and opens its pull request against. */
  BASE_BRANCH: nonEmpty,
});

const settleEnvSchema = z.object({
  GITHUB_REPOSITORY: nonEmpty,
  TICKET_NUMBER: z.coerce.number().int().positive(),
  TICKET_BRANCH: nonEmpty,
  /** When the claim landed, written by `pick`. A pull request older than this is not this Run's. */
  RUN_STARTED_AT: isoDate,
  /** `job.status`, so a cancelled or timed-out job settles as the laptop settles a reaped Run. */
  JOB_STATUS: nonEmpty,
  RUN_URL: nonEmpty,
  /**
   * Where `claude-code-action` wrote the session's output, from its `execution_file` output.
   * Optional: the Claude step writes none if it never started one, and the settle step runs on
   * `always()`.
   */
  EXECUTION_FILE: z.string().trim().optional(),
});

/**
 * A session's whole transcript, so big enough to be worth refusing rather than loading. Only the
 * last `result` message is reported from it; see `lib/foreman/execution-report.ts`.
 */
const MAX_EXECUTION_FILE_BYTES = 64 * 1024 * 1024;

/**
 * The execution output as text, or `null` with a reason logged.
 *
 * Never throws: this is the diagnostic half of settling a Run, and a missing or unreadable file
 * must not stop the Ticket being put back where a host will pick it up.
 */
function readExecutionOutput(path: string | undefined): string | null {
  if (path === undefined || path === "") return null;
  try {
    const bytes = statSync(path).size;
    if (bytes > MAX_EXECUTION_FILE_BYTES) {
      console.log(
        `The Claude execution output is ${bytes} bytes, past the ${MAX_EXECUTION_FILE_BYTES}-byte limit, so it was not read.`,
      );
      return null;
    }
    return readFileSync(path, "utf8");
  } catch (error) {
    console.log(
      `Could not read the Claude execution output (${error instanceof Error ? error.message : "unknown error"}).`,
    );
    return null;
  }
}

/** Step outputs, or stdout when this is run by hand outside Actions. */
function emit(values: Record<string, string>): void {
  const text = formatOutputs(values);
  const path = process.env.GITHUB_OUTPUT;
  if (path === undefined || path.trim() === "") {
    process.stdout.write(text);
    return;
  }
  appendFileSync(path, text);
}

async function pick(): Promise<void> {
  const environment = parseEnv(
    pickEnvSchema,
    process.env,
    "the cloud backup build",
  );
  const host = ghHost(environment.GITHUB_REPOSITORY);
  const picked = await pickAndClaim(host, environment.BASE_BRANCH);

  if (!picked.built) {
    console.log(`Building nothing: ${picked.why}`);
    // An empty `number` is what the workflow's later steps check, so "nothing to do" is a green
    // run that builds nothing rather than a failure.
    emit({ number: "", why: picked.why });
    return;
  }

  console.log(
    `Claimed #${picked.ticket.number} (${picked.complexity}) on ${picked.branch}, building with ${picked.model}.`,
  );
  emit({
    number: String(picked.ticket.number),
    title: picked.ticket.title,
    branch: picked.branch,
    complexity: picked.complexity,
    model: picked.model,
    allowed_tools: picked.allowedTools,
    started_at: picked.startedAt.toISOString(),
    prompt: picked.prompt,
  });
}

async function settleRun(): Promise<void> {
  const environment = parseEnv(
    settleEnvSchema,
    process.env,
    "the cloud backup build's settle step",
  );
  const host = ghHost(environment.GITHUB_REPOSITORY);
  const settlement = await settle(host, {
    issue: environment.TICKET_NUMBER,
    branch: environment.TICKET_BRANCH,
    startedAt: environment.RUN_STARTED_AT,
    jobStatus: environment.JOB_STATUS,
    runUrl: environment.RUN_URL,
    executionOutput: readExecutionOutput(environment.EXECUTION_FILE),
  });

  console.log(
    settlement.pullRequest === null
      ? `#${environment.TICKET_NUMBER} opened no pull request (${settlement.priorFailures} earlier failure(s)) -> ${settlement.status}`
      : `#${environment.TICKET_NUMBER} opened pull request #${settlement.pullRequest} -> ${settlement.status}`,
  );
  emit({
    outcome: settlement.outcome,
    status: settlement.status,
    pull_request:
      settlement.pullRequest === null ? "" : String(settlement.pullRequest),
    prior_failures: String(settlement.priorFailures),
    // The diagnosis quotes the session's own last words, so it is the one output whose text an
    // agent chose. `formatOutputs` refuses a value holding the heredoc delimiter rather than
    // escaping it, and refusing here would lose the whole report over one word in it.
    diagnosis: settlement.diagnosis
      .join("\n")
      .replaceAll(OUTPUT_DELIMITER, "[delimiter]"),
  });
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "pick") {
    await pick();
    return;
  }
  if (command === "settle") {
    await settleRun();
    return;
  }
  throw new Error(
    `expected one argument, "pick" or "settle", not ${command === undefined ? "nothing" : `"${command}"`}`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
