import {
  ALLOWED_TOOLS,
  FAILURE_MARKER,
  JOB_TIMEOUT_MINUTES,
  MAX_ATTEMPTS,
  MODELS,
  type Complexity,
} from "./config";
import {
  chooseTickets,
  claimVerdict,
  modelFor,
  outcomeOf,
  pickFreshPullRequest,
  readyLongEnough,
  readySince,
  statusForOutcome,
  whyFailed,
  type ClaimVerdict,
  type LabelEvent,
  type Outcome,
  type Ticket,
} from "./decide";
import { summariseExecution } from "./execution-report";
import { ALL_STATUSES, STATUS, type Status } from "./labels";
import { branchName, buildPrompt } from "./prompt";

/**
 * Everything the cloud backup does to the outside world, in one injectable shape.
 *
 * The orchestration below is the part worth testing — what is read before what, that attempts
 * are counted before this Run's own failure comment is added, that a lost claim stops the build
 * — and none of that is testable through `gh`. `lib/foreman/gh.ts` is the real implementation.
 */
export type Host = {
  now(): Date;
  log(message: string): void;
  listTickets(): Promise<Ticket[]>;
  /** The issue's timeline, narrowed to `labeled`/`unlabeled` entries. */
  labelEvents(issue: number): Promise<LabelEvent[]>;
  /** The issue's labels, read fresh. Used for the post-claim re-check and nothing else. */
  labelsOf(issue: number): Promise<string[]>;
  /** When `branch` was last pushed, or `null` if the remote has no such branch. */
  branchTip(branch: string): Promise<Date | null>;
  setStatus(issue: number, add: Status, remove: Status[]): Promise<void>;
  comment(issue: number, body: string): Promise<void>;
  countFailedAttempts(issue: number, marker: string): Promise<number>;
  openPullRequests(
    branch: string,
  ): Promise<{ number: number; updatedAt: Date }[]>;
};

export type Claimed = {
  built: true;
  ticket: Ticket;
  branch: string;
  complexity: Complexity;
  model: string;
  prompt: string;
  allowedTools: string;
  /**
   * The instant the claim landed, and the line a pull request has to be newer than to count as
   * this Run's work. Taken before the build starts, never after.
   */
  startedAt: Date;
};

export type Picked = Claimed | { built: false; why: string };

/**
 * Find a Ticket the laptop has left unclaimed, claim it, and check the claim stuck.
 *
 * Nothing here is a lock. The claim is `status:running` arriving on the issue, the re-check is a
 * second read of the same labels plus the branch, and a Ticket this returns `built: false` for is
 * left exactly as it was found — the cloud never puts a Ticket back to `status:ready` after
 * losing a race, because the host that won it owns the label now.
 */
export async function pickAndClaim(
  host: Host,
  baseBranch: string,
): Promise<Picked> {
  const candidates = chooseTickets(await host.listTickets());
  if (candidates.length === 0) {
    return {
      built: false,
      why: "no open Ticket is lane:claude and status:ready with no open blocker",
    };
  }

  for (const ticket of candidates) {
    const since = readySince(await host.labelEvents(ticket.number));
    if (since === null) {
      host.log(
        `  #${ticket.number} has no status:ready label event to read an age from; leaving it to the laptop`,
      );
      continue;
    }
    if (!readyLongEnough(since, host.now())) {
      host.log(
        `  #${ticket.number} became status:ready at ${since.toISOString()}, too recently; leaving it to the laptop`,
      );
      continue;
    }

    const branch = branchName(ticket.number);
    host.log(
      `  #${ticket.number} has been status:ready since ${since.toISOString()}; claiming it`,
    );
    await host.setStatus(ticket.number, STATUS.running, ALL_STATUSES);

    let verdict: ClaimVerdict;
    try {
      verdict = claimVerdict({
        labels: await host.labelsOf(ticket.number),
        branchTip: await host.branchTip(branch),
        readySince: since,
      });
    } catch (error) {
      // Put the Ticket back before giving up. A Ticket left at `status:running` with nothing
      // running is invisible to both hosts — the laptop and the cloud each only ever pick up
      // `status:ready` — so it would wait for a human who has no reason to look.
      host.log(
        `  could not verify the claim on #${ticket.number}; returning it to ${STATUS.ready}`,
      );
      try {
        await host.setStatus(ticket.number, STATUS.ready, ALL_STATUSES);
      } catch (restoreError) {
        // Reported, never rethrown: the first failure is the one worth reading, and replacing it
        // with this one would hide why the claim could not be verified at all.
        host.log(
          `  and could not return it: ${(restoreError as Error).message}`,
        );
      }
      throw error;
    }
    if (!verdict.held) {
      return {
        built: false,
        why: `#${ticket.number} was claimed but ${verdict.why}; building nothing`,
      };
    }

    const { complexity, model } = modelFor(ticket.labels, MODELS);
    return {
      built: true,
      ticket,
      branch,
      complexity,
      model,
      prompt: buildPrompt(ticket, branch, baseBranch),
      allowedTools: ALLOWED_TOOLS,
      startedAt: host.now(),
    };
  }

  return {
    built: false,
    why: `none of the ${candidates.length} ready Ticket(s) has carried status:ready long enough to count as unclaimed`,
  };
}

export type Settlement = {
  outcome: Outcome;
  status: Status;
  pullRequest: number | null;
  /** Failed attempts already on the Ticket, not counting this Run's. */
  priorFailures: number;
  /**
   * One line per fact about why no pull request appeared, for the job summary and the job log.
   * Empty when there is a pull request, because then there is nothing to explain.
   */
  diagnosis: string[];
};

/**
 * Why a Run that opened no pull request opened none, as far as this can be told afterwards.
 *
 * Ticket #524. The two cloud Runs that ever claimed a Ticket both ended `success` and pushed
 * nothing, and the run page recorded neither fact — so the next one says both: whether the branch
 * reached the remote at all, which separates "the push failed" from "the push worked and the pull
 * request did not", and then how the session itself ended.
 *
 * Never throws. A diagnosis that fails is a line in the report; settling the Ticket is the part
 * that must happen either way.
 */
async function diagnose(
  host: Host,
  run: { branch: string; startedAt: Date; executionOutput: string | null },
): Promise<string[]> {
  const lines: string[] = [];
  try {
    const tip = await host.branchTip(run.branch);
    if (tip === null) {
      lines.push(
        `\`${run.branch}\` does not exist on the remote, so the Run pushed nothing.`,
      );
    } else if (tip < run.startedAt) {
      lines.push(
        `\`${run.branch}\` was last pushed at ${tip.toISOString()}, before this Run started, so the Run pushed nothing of its own.`,
      );
    } else {
      lines.push(
        `\`${run.branch}\` was last pushed at ${tip.toISOString()}, during this Run, so the push worked and the pull request is what did not happen.`,
      );
    }
  } catch (error) {
    lines.push(
      `Whether \`${run.branch}\` reached the remote could not be read (${error instanceof Error ? error.message : "unknown error"}).`,
    );
  }
  return [...lines, ...summariseExecution(run.executionOutput)];
}

/**
 * End the Run the way the laptop ends one, so a Ticket carries the same history whichever host
 * built it. `settle` in foreman's `src/tick.ts` is the original.
 *
 * The order is load-bearing: the prior failures are counted *before* this Run's own marker
 * comment is posted, or a first failure would read as a second and send the Ticket straight to
 * `status:needs-human`.
 */
export async function settle(
  host: Host,
  run: {
    issue: number;
    branch: string;
    startedAt: Date;
    jobStatus: string;
    runUrl: string;
    /**
     * The contents of the Claude step's `execution_file`, or `null` when the step wrote none.
     * Used only on the path where no pull request appeared, which is the only path with anything
     * to explain.
     */
    executionOutput?: string | null;
  },
): Promise<Settlement> {
  const pullRequest = pickFreshPullRequest(
    await host.openPullRequests(run.branch),
    run.startedAt,
  );

  if (pullRequest !== null) {
    const status = statusForOutcome("review");
    host.log(`  #${run.issue} opened PR #${pullRequest} -> ${status}`);
    await host.setStatus(run.issue, status, ALL_STATUSES);
    return {
      outcome: "review",
      status,
      pullRequest,
      priorFailures: 0,
      diagnosis: [],
    };
  }

  const diagnosis = await diagnose(host, {
    branch: run.branch,
    startedAt: run.startedAt,
    executionOutput: run.executionOutput ?? null,
  });

  const priorFailures = await host.countFailedAttempts(
    run.issue,
    FAILURE_MARKER,
  );
  const outcome = outcomeOf(null, priorFailures, MAX_ATTEMPTS);
  const status = statusForOutcome(outcome);
  const why = whyFailed(run.jobStatus, JOB_TIMEOUT_MINUTES);

  host.log(`  #${run.issue} ${why} -> ${status}`);
  for (const line of diagnosis) host.log(`  ${line}`);
  await host.comment(
    run.issue,
    `${FAILURE_MARKER}\nCloud Run ${why}. Log: ${run.runUrl}`,
  );
  await host.setStatus(run.issue, status, ALL_STATUSES);
  return { outcome, status, pullRequest: null, priorFailures, diagnosis };
}
