/**
 * The `gh` half of the cloud backup fix, as `.github/workflows/cloud-foreman-fix.yml` invokes it.
 *
 * Ticket #527. The laptop supervisor (`fieldjw96/foreman`) is unchanged and is still the thing
 * that sends a Run back to a broken pull request. This is the backup for when the laptop is off:
 * a pull request whose CI is red, whose review asked for changes, or which conflicts with `main`,
 * and which nothing has claimed in twenty minutes, gets a cloud Run instead.
 *
 * Two commands, one per job of that workflow:
 *
 *     npm run foreman:cloud-fix -- select    # choose, claim, verify the claim, emit outputs
 *     npm run foreman:cloud-fix -- settle    # status:review, and whether to dispatch the Gate
 *
 * This file is the edge: environment in, `gh` out, step outputs back. Every rule it applies lives
 * in `lib/foreman/fix.ts`, tested offline, for the reason `scripts/cloud-foreman-build.ts` gives:
 * a supervisor whose decisions can only be observed by letting it loose on the real queue is one
 * nobody can change with any confidence.
 */

import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import { promisify } from "node:util";

import { z } from "zod";

import { parseEnv } from "../lib/env/parse-env";
import { ALLOWED_TOOLS, MODELS } from "../lib/foreman/config";
import { modelFor } from "../lib/foreman/decide";
import {
  FIX_MARKER,
  NEEDS_FIX_FOR_MINUTES,
  isGateFindingAuthor,
  isGateReviewer,
} from "../lib/foreman/config";
import {
  buildFixPrompt,
  claimComment,
  codeChecks,
  countFixAttempts,
  decideFix,
  fixClaimVerdict,
  gateRejectionIsCurrent,
  needsReviewRequest,
  orderCandidates,
  pullRequestRowSchema,
  settleOutcome,
  toPullRequest,
  type FixTicket,
  type OpenPullRequest,
} from "../lib/foreman/fix";
import { ALL_STATUSES, STATUS, type Status } from "../lib/foreman/labels";
import { OUTPUT_DELIMITER, formatOutputs } from "../lib/foreman/outputs";

const execFileAsync = promisify(execFile);

/**
 * Every `gh` call goes through here as an argv array, never a command string, for the reason
 * `lib/foreman/gh.ts` gives: a shell string loses arguments to quoting often enough that the
 * unsafe form is worth making impossible rather than discouraged.
 */
async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, {
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

const nonEmpty = z.string().trim().min(1);

const selectEnvSchema = z.object({
  GITHUB_REPOSITORY: nonEmpty,
  /** `true` on a `workflow_dispatch` that only wants the decision. Absent on every other run. */
  CLOUD_FIX_DRY_RUN: z.string().trim().optional(),
  GITHUB_SERVER_URL: z.string().trim().optional(),
  GITHUB_RUN_ID: z.string().trim().optional(),
});

const settleEnvSchema = z.object({
  GITHUB_REPOSITORY: nonEmpty,
  CLOUD_FIX_PULL_REQUEST: z.coerce.number().int().positive(),
  CLOUD_FIX_ISSUE: z.coerce.number().int().positive(),
  /** The head commit the select job claimed. The branch moved if the head is not this. */
  CLOUD_FIX_HEAD_SHA: nonEmpty,
  CLOUD_FIX_STARTED_AT: nonEmpty,
  /**
   * `needs.fix.result`, read through a schema like anything else from outside. Anything this does
   * not recognise is read as a failure, which is the answer that still settles the Ticket.
   */
  CLOUD_FIX_CONCLUSION: z
    .enum(["success", "failure", "cancelled", "skipped"])
    .catch("failure"),
  /**
   * `held` when the select job verified its claim, `lost` when another host had taken the Ticket
   * in the claim window. Empty when the select job was killed before it could say, which is read
   * as `held`: an unknown claim must still be settled, because a Ticket left at `status:running`
   * is one both hosts leave alone for ever.
   */
  CLOUD_FIX_CLAIM: z.string().trim().optional(),
});

const ticketSchema = z.looseObject({
  number: z.number().int().positive(),
  state: z.string(),
  labels: z.array(z.looseObject({ name: z.string() })),
  comments: z.array(z.looseObject({ body: z.string() })),
});

const findingsReviewsSchema = z.looseObject({
  reviews: z.array(
    z.looseObject({
      author: z.looseObject({ login: z.string() }).nullish(),
      state: z.string(),
      body: z.string().nullish(),
    }),
  ),
});

/** One row from `GET /repos/{owner}/{repo}/pulls/{pull_number}/comments`. */
const reviewCommentSchema = z.looseObject({
  user: z.looseObject({ login: z.string() }).nullish(),
  body: z.string(),
});

const headAndCommentsSchema = z.looseObject({
  headRefOid: z.string(),
  comments: z.array(z.looseObject({ body: z.string(), createdAt: z.string() })),
});

const baseCommitSchema = z.looseObject({
  commit: z.looseObject({ committer: z.looseObject({ date: z.string() }) }),
});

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

/** A line for the job log and, when there is one, the run page. */
function summary(line: string): void {
  console.log(line);
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path !== undefined && path.trim() !== "") {
    appendFileSync(path, `${line}\n`);
  }
}

/** `gh` errors carry a stack; only the first line belongs in a job log. */
function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0] ?? message;
}

async function listOpenPullRequests(repo: string): Promise<OpenPullRequest[]> {
  const out = await gh([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    // 20, not 50, for the reason foreman's `listOpenPullRequests` gives: each row carries its
    // commits, its reviews and its whole check rollup, and GitHub costs a GraphQL query by the
    // nodes it *could* return. At 50 this asks for more than the ceiling and fails outright.
    "--limit",
    "20",
    "--json",
    "number,headRefName,headRefOid,baseRefName,body,commits,reviews,statusCheckRollup,mergeable",
  ]);
  return z
    .array(pullRequestRowSchema)
    .parse(JSON.parse(out))
    .map((row) => toPullRequest(row));
}

/** The Ticket a pull request closes, or `null` when there is no open issue with that number. */
async function readTicket(
  repo: string,
  issue: number,
): Promise<FixTicket | null> {
  try {
    const parsed = ticketSchema.parse(
      JSON.parse(
        await gh([
          "issue",
          "view",
          String(issue),
          "--repo",
          repo,
          "--json",
          "number,state,labels,comments",
        ]),
      ),
    );
    if (parsed.state !== "OPEN") return null;
    return {
      number: parsed.number,
      labels: parsed.labels.map((label) => label.name),
      comments: parsed.comments.map((comment) => ({ body: comment.body })),
    };
  } catch (error) {
    // A "Closes #N" pointing at something that is not an open issue in this repository. Not an
    // error worth stopping the sweep for.
    console.log(`  could not read #${issue}: ${firstLine(error)}`);
    return null;
  }
}

/**
 * When the base branch last moved, which is half of how a conflict is dated. Cached per branch:
 * almost every pull request here targets `main`, and this would otherwise be one API call per
 * pull request for the same answer.
 */
function baseCommitReader(
  repo: string,
): (branch: string) => Promise<string | null> {
  const cache = new Map<string, string | null>();
  return async (branch: string) => {
    const cached = cache.get(branch);
    if (cached !== undefined) return cached;
    let at: string | null = null;
    try {
      at = baseCommitSchema.parse(
        JSON.parse(await gh(["api", `repos/${repo}/commits/${branch}`])),
      ).commit.committer.date;
    } catch (error) {
      // Without it a conflict is dated from the branch's own last commit, which is older and so
      // acts sooner. Saying so is better than pretending the read succeeded.
      console.log(
        `  could not read ${branch}'s last commit: ${firstLine(error)}`,
      );
    }
    cache.set(branch, at);
    return at;
  };
}

/**
 * What the Gate objected to, as the text a Run needs to act on it. `reviewFindings` in foreman's
 * `src/pulls.ts` aims at the same split: the verdict body carries the headline finding and the
 * inline comments carry the ones attached to particular lines.
 *
 * The verdict comes from `gh pr view --json reviews`. The line notes do **not** come from that
 * command's `comments` field: that field is the pull request conversation (issue comments), and
 * the Gate's findings are review comments on the diff. Those are listed by
 * `GET /repos/{owner}/{repo}/pulls/{pull_number}/comments`, authored as `claude[bot]` — see
 * {@link isGateFindingAuthor}.
 */
async function reviewFindings(
  repo: string,
  pullRequest: number,
): Promise<string> {
  const { reviews } = findingsReviewsSchema.parse(
    JSON.parse(
      await gh([
        "pr",
        "view",
        String(pullRequest),
        "--repo",
        repo,
        "--json",
        "reviews",
      ]),
    ),
  );

  const inlineComments = z
    .array(reviewCommentSchema)
    .parse(
      JSON.parse(
        await gh([
          "api",
          "--paginate",
          `repos/${repo}/pulls/${pullRequest}/comments`,
        ]),
      ),
    );

  const rejections = reviews.filter(
    (review) =>
      isGateReviewer(review.author?.login) &&
      review.state === "CHANGES_REQUESTED",
  );
  const verdict = rejections[rejections.length - 1];

  const inline = inlineComments
    .filter((comment) => isGateFindingAuthor(comment.user?.login))
    .map((comment) => comment.body)
    .join("\n\n");

  return [verdict?.body ?? "", inline]
    .filter((part) => part !== "")
    .join("\n\n")
    .trim();
}

/** The tail of whatever failed on this branch. `failedCheckLog` in foreman's `src/pulls.ts`. */
async function failedCheckLog(
  repo: string,
  branch: string,
  lines = 80,
): Promise<string> {
  try {
    const id = (
      await gh([
        "run",
        "list",
        "--repo",
        repo,
        "--branch",
        branch,
        "--limit",
        "1",
        "--json",
        "databaseId",
        "--jq",
        ".[0].databaseId",
      ])
    ).trim();
    if (id === "") return "";
    const log = await gh(["run", "view", id, "--repo", repo, "--log-failed"]);
    return log.split(/\r?\n/).slice(-lines).join("\n");
  } catch {
    // A log we cannot read is not a reason to skip the fix. The Run can re-run the checks.
    return "";
  }
}

/** `setStatus` in `lib/foreman/gh.ts`: the label being added is never also removed. */
async function setStatus(
  repo: string,
  issue: number,
  status: Status,
): Promise<void> {
  const args = [
    "issue",
    "edit",
    String(issue),
    "--repo",
    repo,
    "--add-label",
    status,
  ];
  for (const label of ALL_STATUSES.filter(
    (candidate) => candidate !== status,
  )) {
    args.push("--remove-label", label);
  }
  await gh(args);
}

function runUrl(environment: {
  GITHUB_REPOSITORY: string;
  GITHUB_SERVER_URL?: string | undefined;
  GITHUB_RUN_ID?: string | undefined;
}): string | null {
  const id = environment.GITHUB_RUN_ID;
  if (id === undefined || id === "") return null;
  const server = environment.GITHUB_SERVER_URL ?? "https://github.com";
  return `${server}/${environment.GITHUB_REPOSITORY}/actions/runs/${id}`;
}

async function select(): Promise<void> {
  const environment = parseEnv(
    selectEnvSchema,
    process.env,
    "the cloud backup fix",
  );
  const repo = environment.GITHUB_REPOSITORY;
  const dryRun = environment.CLOUD_FIX_DRY_RUN === "true";
  const now = new Date();
  const baseCommitAt = baseCommitReader(repo);

  const candidates = orderCandidates(await listOpenPullRequests(repo));
  console.log(
    `${candidates.length} open pull request(s) closing a Ticket, at ${now.toISOString()}` +
      (dryRun ? " (dry run: nothing will be claimed)" : ""),
  );

  for (const pullRequest of candidates) {
    const issue = pullRequest.issue;
    // `orderCandidates` has dropped these already; the check is what narrows the type.
    if (issue === null) continue;

    const ticket = await readTicket(repo, issue);
    const decision = decideFix(
      {
        pullRequest,
        ticket,
        baseLastCommitAt: await baseCommitAt(pullRequest.baseBranch),
      },
      now,
    );
    console.log(
      `- PR #${pullRequest.number} (#${issue}): ${decision.action} — ${decision.why}`,
    );

    if (decision.action === "skip") continue;

    if (decision.action === "needs-human") {
      if (dryRun) {
        summary(
          `Dry run: Ticket #${issue} would be set to ${STATUS.needsHuman} — pull request #${pullRequest.number} ${decision.why}.`,
        );
        continue;
      }
      await setStatus(repo, issue, STATUS.needsHuman);
      summary(
        `Pull request #${pullRequest.number} ${decision.why}, so Ticket #${issue} is now ${STATUS.needsHuman}.`,
      );
      continue;
    }

    // Unreachable: `decideFix` only answers "fix" when there is an open Ticket. The check is
    // what narrows the type for the claim below.
    if (ticket === null) continue;

    if (dryRun) {
      summary(
        `Dry run: pull request #${pullRequest.number} would be fixed — it ${decision.why}. Nothing was claimed.`,
      );
      return;
    }

    // Comment before labelling, as foreman does: the comment is the attempt counter both hosts
    // read, and a claim that labelled first and then failed to comment would be an attempt
    // nothing had counted.
    await gh([
      "issue",
      "comment",
      String(issue),
      "--repo",
      repo,
      "--body",
      claimComment(pullRequest, runUrl(environment)),
    ]);

    // Before `status:running`, deliberately — a #507 nit. These are the outputs the settle job
    // needs to put the Ticket back, so a job killed between the two writes still leaves the
    // label clearable. `status:running` is the one label nothing else clears, and a Ticket stuck
    // at it is one both hosts leave alone for good.
    emit({
      pull_request: String(pullRequest.number),
      issue: String(issue),
      branch: pullRequest.branch,
      base_branch: pullRequest.baseBranch,
      head_sha: pullRequest.headSha,
      started_at: now.toISOString(),
      // The Ticket's own complexity, as `launchRun` in foreman's `src/launch.ts` picks it for a
      // fix Run too: a `complexity:high` Ticket is no easier to fix than it was to build.
      model: modelFor(ticket.labels, MODELS).model,
      // `ALLOWED_TOOLS` in `lib/foreman/config.ts`: foreman's own list, minus the PowerShell the
      // Linux runner does not have.
      allowed_tools: ALLOWED_TOOLS,
    });

    await setStatus(repo, issue, STATUS.running);

    // The claim is not a lock, so it is read back: `claimVerdict` in `lib/foreman/decide.ts` and
    // `pickAndClaim` in `lib/foreman/cloud-build.ts` are the pattern. Two hosts fixing one pull
    // request push to the same branch, which is worse than two hosts building one Ticket.
    let after: FixTicket | null;
    try {
      after = await reReadTicket(repo, issue);
    } catch (error) {
      // A claim that cannot be verified is not a claim that was lost, and the two must not be
      // treated alike: backing off here would leave the Ticket at `status:running` with nothing
      // running, which both hosts read as "someone is on it" and leave alone for good. So this
      // returns it to `status:review` itself and says why, the same shape `pickAndClaim` in
      // `lib/foreman/cloud-build.ts` uses when it cannot verify a build claim.
      summary(
        `Could not verify the claim on Ticket #${issue} (${firstLine(error)}); returning it to ${STATUS.review} and starting nothing.`,
      );
      try {
        await setStatus(repo, issue, STATUS.review);
      } catch (restoreError) {
        // Reported, never rethrown: the settle job clears the label on the strength of the
        // outputs already written, so this is a second chance rather than the only one.
        summary(`  and could not return it: ${firstLine(restoreError)}`);
      }
      return;
    }

    const verdict = fixClaimVerdict({
      labels: after?.labels ?? [],
      markersBefore: decision.attempts,
      markersAfter:
        after === null
          ? decision.attempts + 1
          : countFixAttempts(after.comments),
      claimedHead: pullRequest.headSha,
      headNow: await headOf(repo, pullRequest.number),
    });
    if (!verdict.held) {
      // The Ticket is left exactly as it is found, for the reason `pickAndClaim` gives: the host
      // that won the race owns the label now, and clearing it would take the claim off a live
      // Run. `claim=lost` keeps the settle job from touching it either.
      emit({ claim: "lost" });
      summary(
        `Backing off pull request #${pullRequest.number} (Ticket #${issue}): ${verdict.why}. The other host keeps the Ticket; this run starts nothing.`,
      );
      return;
    }
    emit({ claim: "held" });

    // `codeChecks`, not every failing check: the Gate's own `review` check is no reason to read a
    // log. `buildFixPrompt` filters the names it prints the same way, so the brief cannot name it
    // however this is called.
    const red = codeChecks(pullRequest);
    emit({
      prompt: buildFixPrompt({
        repo,
        pullRequest,
        issue,
        // Only a rejection newer than the last commit, a #507 nit: an old one has been answered,
        // and handing it on sends the Run to change code that was changed in answer to it.
        findings: gateRejectionIsCurrent(pullRequest)
          ? await reviewFindings(repo, pullRequest.number)
          : "",
        checkLog:
          red.length > 0 ? await failedCheckLog(repo, pullRequest.branch) : "",
      }).replaceAll(OUTPUT_DELIMITER, "[delimiter]"),
    });

    summary(
      `Sending a cloud fix Run to pull request #${pullRequest.number} (Ticket #${issue}): it ${decision.why}. Attempt ${decision.attempts + 1}.`,
    );
    // One pull request per run, which is also what the workflow's single concurrency slot
    // enforces. The next sweep takes the next one.
    return;
  }

  console.log(
    `Nothing to fix: no open pull request has been broken for ${NEEDS_FIX_FOR_MINUTES} minutes with its Ticket unclaimed.`,
  );
}

/**
 * The Ticket again, for the post-claim check, and this one does not swallow its errors.
 *
 * {@link readTicket} answers `null` for both "there is no such open issue" and "the read fell
 * over", which is right when choosing a candidate and wrong when verifying a claim: the second
 * would read as "something took the Ticket" and back off a claim that was never lost.
 */
async function reReadTicket(
  repo: string,
  issue: number,
): Promise<FixTicket | null> {
  const parsed = ticketSchema.parse(
    JSON.parse(
      await gh([
        "issue",
        "view",
        String(issue),
        "--repo",
        repo,
        "--json",
        "number,state,labels,comments",
      ]),
    ),
  );
  if (parsed.state !== "OPEN") return null;
  return {
    number: parsed.number,
    labels: parsed.labels.map((label) => label.name),
    comments: parsed.comments.map((comment) => ({ body: comment.body })),
  };
}

/** The pull request's head now, or `null` when it could not be read. */
async function headOf(
  repo: string,
  pullRequest: number,
): Promise<string | null> {
  try {
    return headAndCommentsSchema.parse(
      JSON.parse(
        await gh([
          "pr",
          "view",
          String(pullRequest),
          "--repo",
          repo,
          "--json",
          "headRefOid,comments",
        ]),
      ),
    ).headRefOid;
  } catch (error) {
    console.log(
      `  could not re-read pull request #${pullRequest}: ${firstLine(error)}`,
    );
    return null;
  }
}

async function settle(): Promise<void> {
  const environment = parseEnv(
    settleEnvSchema,
    process.env,
    "the cloud backup fix's settle step",
  );
  const repo = environment.GITHUB_REPOSITORY;
  const pullRequest = environment.CLOUD_FIX_PULL_REQUEST;
  const issue = environment.CLOUD_FIX_ISSUE;

  if (environment.CLOUD_FIX_CLAIM === "lost") {
    // The select job backed off: another host holds this Ticket, and its status label is that
    // host's to move. Settling would take `status:running` off a Run that is still going.
    emit({ new_commit: "false", request_review: "false" });
    summary(
      `Ticket #${issue} was claimed by another host while this run was claiming it, so nothing is settled here.`,
    );
    return;
  }

  let headAfter: string | null = null;
  let comments: { body: string; createdAt: string }[] = [];
  try {
    const parsed = headAndCommentsSchema.parse(
      JSON.parse(
        await gh([
          "pr",
          "view",
          String(pullRequest),
          "--repo",
          repo,
          "--json",
          "headRefOid,comments",
        ]),
      ),
    );
    headAfter = parsed.headRefOid;
    comments = parsed.comments.map((comment) => ({
      body: comment.body,
      createdAt: comment.createdAt,
    }));
  } catch (error) {
    // A head we cannot read is read as unchanged: the Ticket still has to leave `status:running`,
    // and claiming a commit landed when we do not know is worse than not.
    console.log(
      `  could not read pull request #${pullRequest}: ${firstLine(error)}`,
    );
  }

  const outcome = settleOutcome({
    headBefore: environment.CLOUD_FIX_HEAD_SHA,
    headAfter,
    conclusion: environment.CLOUD_FIX_CONCLUSION,
  });
  await setStatus(repo, issue, outcome.status);

  const wantsReview =
    outcome.newCommit &&
    needsReviewRequest(comments, environment.CLOUD_FIX_STARTED_AT);
  emit({
    new_commit: String(outcome.newCommit),
    request_review: String(wantsReview),
  });

  summary(
    `Cloud fix Run on pull request #${pullRequest} is done: ${outcome.why}. Ticket #${issue} is now ${outcome.status}.`,
  );
  if (outcome.newCommit && !wantsReview) {
    summary(
      "A /review was already asked for since the fix started, so this run does not dispatch the Gate.",
    );
  }
  if (!outcome.newCommit) {
    summary(
      `The attempt is still counted: the \`${FIX_MARKER}\` comment the claim wrote is on the Ticket whatever happened next.`,
    );
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === "select") {
    await select();
    return;
  }
  if (command === "settle") {
    await settle();
    return;
  }
  throw new Error(
    `expected one argument, "select" or "settle", not ${command === undefined ? "nothing" : `"${command}"`}`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
