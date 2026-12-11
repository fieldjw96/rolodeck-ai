/**
 * The `gh` half of the cloud backup for Foreman's fix path. Every rule it applies lives in
 * `lib/cloud-foreman/fix.ts`, under `npm test`; this file only talks to GitHub and to the
 * workflow around it, because a decision made in a `run:` block is a decision nothing can test.
 *
 * Two subcommands, one per job in `.github/workflows/cloud-foreman-fix.yml`:
 *
 *   select  Read every open pull request, pick the first that has needed a fix for twenty
 *           minutes with nobody claiming it, claim its Ticket, and print the fix prompt for
 *           the job that runs the agent. Prints nothing when there is nothing to do, which is
 *           the normal outcome of almost every run.
 *   settle  After the agent: say whether the branch moved, leave the Ticket at status:review
 *           either way, and say whether a /review still has to be asked for.
 */

import { appendFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { z } from "zod";

import {
  ALL_STATUSES,
  GATE_REVIEWER,
  STATUS,
  type FixTicket,
  type OpenPullRequest,
  buildFixPrompt,
  claimComment,
  codeChecks,
  decideFix,
  needsReviewRequest,
  orderCandidates,
  pullRequestRowSchema,
  settleOutcome,
  toPullRequest,
} from "../lib/cloud-foreman/fix";

const run = promisify(execFile);

/**
 * Every gh call goes through here as an argv array, never a command string, for the reason
 * Foreman's own wrapper gives: a shell string loses arguments to quoting and does it silently.
 */
async function gh(args: string[]): Promise<string> {
  const { stdout } = await run("gh", args, { maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(
      `${name} is not set, and this script cannot work out the answer itself`,
    );
  }
  return value;
}

/** A workflow output, written so a multi-line value survives. */
function output(name: string, value: string): void {
  const file = process.env.GITHUB_OUTPUT;
  if (file === undefined || file === "") {
    console.log(`[output] ${name}=${value.split("\n")[0] ?? ""}`);
    return;
  }
  const delimiter = `CLOUDFIX_${name.toUpperCase()}_${Math.random().toString(36).slice(2)}`;
  appendFileSync(
    file,
    `${name}<<${delimiter}\n${value}\n${delimiter}\n`,
    "utf8",
  );
}

function summary(line: string): void {
  console.log(line);
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file !== undefined && file !== "")
    appendFileSync(file, `${line}\n`, "utf8");
}

const issueSchema = z.looseObject({
  number: z.number().int().positive(),
  state: z.string(),
  labels: z.array(z.looseObject({ name: z.string() })),
  comments: z.array(z.looseObject({ body: z.string() })),
});

const commentsSchema = z.looseObject({
  comments: z.array(z.looseObject({ body: z.string(), createdAt: z.string() })),
});

const reviewsSchema = z.looseObject({
  reviews: z.array(
    z.looseObject({
      author: z.looseObject({ login: z.string() }).nullish(),
      state: z.string(),
      body: z.string().nullish(),
    }),
  ),
  comments: z.array(
    z.looseObject({
      author: z.looseObject({ login: z.string() }).nullish(),
      body: z.string(),
    }),
  ),
});

const headSchema = z.looseObject({ headRefOid: z.string() });

const baseCommitSchema = z.looseObject({
  commit: z.looseObject({ committer: z.looseObject({ date: z.string() }) }),
});

async function listOpenPullRequests(repo: string): Promise<OpenPullRequest[]> {
  const out = await gh([
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    // 20, not 50, for the reason Foreman gives: each row carries its commits, reviews and
    // whole check rollup, and GitHub costs a GraphQL query by the nodes it *could* return.
    "--limit",
    "20",
    "--json",
    "number,headRefName,headRefOid,baseRefName,body,commits,reviews,statusCheckRollup,mergeable",
  ]);
  const rows = z.array(pullRequestRowSchema).parse(JSON.parse(out));
  return rows.map((row) => toPullRequest(row, GATE_REVIEWER));
}

/** The Ticket a pull request closes, or null when there is no open issue with that number. */
async function readTicket(
  repo: string,
  issue: number,
): Promise<FixTicket | null> {
  try {
    const out = await gh([
      "issue",
      "view",
      String(issue),
      "--repo",
      repo,
      "--json",
      "number,state,labels,comments",
    ]);
    const parsed = issueSchema.parse(JSON.parse(out));
    if (parsed.state !== "OPEN") return null;
    return {
      number: parsed.number,
      labels: parsed.labels.map((l) => l.name),
      comments: parsed.comments.map((c) => ({ body: c.body })),
    };
  } catch (error) {
    // A pull request whose "Closes #N" points at something that is not an issue at all, or an
    // issue in another repository. Not an error worth stopping the sweep for.
    console.log(`  could not read #${issue}: ${firstLine(error)}`);
    return null;
  }
}

/**
 * When the base branch last moved, which is half of how a conflict is dated. Cached per branch
 * name: almost every pull request here targets main, and this would otherwise be one API call
 * per pull request for the same answer.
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
      const out = await gh(["api", `repos/${repo}/commits/${branch}`]);
      at = baseCommitSchema.parse(JSON.parse(out)).commit.committer.date;
    } catch (error) {
      // Without it, a conflict is dated from the branch's own last commit, which is older and
      // so acts sooner. Saying so is better than pretending the read succeeded.
      console.log(
        `  could not read ${branch}'s last commit: ${firstLine(error)}`,
      );
    }
    cache.set(branch, at);
    return at;
  };
}

/** What the Gate objected to, as the text a Run needs. `reviewFindings` in foreman/src/pulls.ts. */
async function reviewFindings(repo: string, pr: number): Promise<string> {
  const out = await gh([
    "pr",
    "view",
    String(pr),
    "--repo",
    repo,
    "--json",
    "reviews,comments",
  ]);
  const data = reviewsSchema.parse(JSON.parse(out));

  const rejections = data.reviews.filter(
    (r) => r.author?.login === GATE_REVIEWER && r.state === "CHANGES_REQUESTED",
  );
  const verdict = rejections[rejections.length - 1];

  const inline = data.comments
    .filter((c) => c.author?.login === GATE_REVIEWER)
    .map((c) => c.body)
    .join("\n\n");

  return [verdict?.body ?? "", inline]
    .filter((part) => part !== "")
    .join("\n\n")
    .trim();
}

/** The tail of whatever failed on this branch. `failedCheckLog` in foreman/src/pulls.ts. */
async function failedCheckLog(
  repo: string,
  branch: string,
  lines = 80,
): Promise<string> {
  try {
    const ids = await gh([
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
    ]);
    const id = ids.trim();
    if (id === "") return "";
    const log = await gh(["run", "view", id, "--repo", repo, "--log-failed"]);
    return log.split(/\r?\n/).slice(-lines).join("\n");
  } catch {
    // A log we cannot read is not a reason to skip the fix. The Run can re-run the checks.
    return "";
  }
}

async function setStatus(
  repo: string,
  issue: number,
  status: string,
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
  for (const label of ALL_STATUSES.filter((l) => l !== status)) {
    args.push("--remove-label", label);
  }
  await gh(args);
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/)[0] ?? message;
}

function runUrl(): string | null {
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  const repo = process.env.GITHUB_REPOSITORY;
  const id = process.env.GITHUB_RUN_ID;
  return repo !== undefined && id !== undefined
    ? `${server}/${repo}/actions/runs/${id}`
    : null;
}

async function select(): Promise<void> {
  const repo = requireEnv("GITHUB_REPOSITORY");
  const dryRun = process.env.CLOUD_FIX_DRY_RUN === "true";
  const now = new Date();
  const baseCommitAt = baseCommitReader(repo);

  const pulls = orderCandidates(await listOpenPullRequests(repo));
  console.log(
    `${pulls.length} open pull request(s) closing a Ticket, at ${now.toISOString()}` +
      (dryRun ? " (dry run: nothing will be claimed)" : ""),
  );

  for (const pr of pulls) {
    const issue = pr.issue;
    if (issue === null) continue;

    const ticket = await readTicket(repo, issue);
    const decision = decideFix(
      {
        pullRequest: pr,
        ticket,
        baseLastCommitAt: await baseCommitAt(pr.baseBranch),
      },
      now,
    );
    console.log(
      `- PR #${pr.number} (#${issue}): ${decision.action} — ${decision.why}`,
    );

    if (decision.action === "skip") continue;

    if (decision.action === "needs-human") {
      if (dryRun) continue;
      await setStatus(repo, issue, STATUS.needsHuman);
      summary(
        `Pull request #${pr.number} ${decision.why}, so Ticket #${issue} is now ` +
          `${STATUS.needsHuman}.`,
      );
      continue;
    }

    if (dryRun) {
      summary(
        `Dry run: pull request #${pr.number} would be fixed — it ${decision.why}.`,
      );
      return;
    }

    // Claim before anything slow, and comment before labelling: the comment is the attempt
    // counter both hosts read, and a claim that labelled first and then failed to comment
    // would be an attempt nothing had counted.
    await gh([
      "issue",
      "comment",
      String(issue),
      "--repo",
      repo,
      "--body",
      claimComment(pr, runUrl()),
    ]);
    await setStatus(repo, issue, STATUS.running);

    // Which pull request, before what to say about it. Gathering the findings and the log
    // tail is several more gh calls, and a claim whose prompt then failed to build must still
    // leave the settle job the numbers it needs: `status:running` is the one label nothing
    // else clears, and a Ticket stuck at it is a Ticket both hosts leave alone for ever. The
    // fix job is guarded on the prompt rather than on these, so a missing prompt skips the
    // agent and settles the Ticket instead of running it with nothing to go on.
    output("pull_request", String(pr.number));
    output("issue", String(issue));
    output("branch", pr.branch);
    output("base_branch", pr.baseBranch);
    output("head_sha", pr.headSha);
    output("started_at", now.toISOString());

    // codeChecks, not pr.failedChecks: the Gate's own `review` check is not a statement about
    // the code, so it is no reason to go and read a log. buildFixPrompt filters the names it
    // prints the same way, so the brief cannot name it however this is called.
    const red = codeChecks(pr);
    output(
      "prompt",
      buildFixPrompt({
        repo,
        pullRequest: pr,
        issue,
        findings: await reviewFindings(repo, pr.number),
        checkLog: red.length > 0 ? await failedCheckLog(repo, pr.branch) : "",
      }),
    );

    summary(
      `Sending a cloud fix Run to pull request #${pr.number} (Ticket #${issue}): ` +
        `it ${decision.why}. Attempt ${decision.attempts + 1}.`,
    );
    // One pull request per run. The next scheduled run takes the next one, which keeps two
    // cloud Runs off two branches of the same repository at once.
    return;
  }

  console.log("Nothing to fix.");
}

async function settle(): Promise<void> {
  const repo = requireEnv("GITHUB_REPOSITORY");
  const pr = Number(requireEnv("CLOUD_FIX_PULL_REQUEST"));
  const issue = Number(requireEnv("CLOUD_FIX_ISSUE"));
  const headBefore = requireEnv("CLOUD_FIX_HEAD_SHA");
  const startedAt = requireEnv("CLOUD_FIX_STARTED_AT");
  // GitHub's own four, read through a schema like anything else from outside: a result this
  // does not recognise is read as a failure, which is the answer that settles the Ticket.
  const conclusion = z
    .enum(["success", "failure", "cancelled", "skipped"])
    .catch("failure")
    .parse(requireEnv("CLOUD_FIX_CONCLUSION"));

  let headAfter: string | null = null;
  let comments: { body: string; createdAt: string }[] = [];
  try {
    const out = await gh([
      "pr",
      "view",
      String(pr),
      "--repo",
      repo,
      "--json",
      "headRefOid,comments",
    ]);
    const parsed = JSON.parse(out);
    headAfter = headSchema.parse(parsed).headRefOid;
    comments = commentsSchema.parse(parsed).comments;
  } catch (error) {
    // A head we cannot read is read as unchanged: the Ticket still has to leave
    // status:running, and claiming a commit landed when we do not know is worse than not.
    console.log(`  could not read pull request #${pr}: ${firstLine(error)}`);
  }

  const outcome = settleOutcome({ headBefore, headAfter, conclusion });
  await setStatus(repo, issue, outcome.status);

  const wantsReview =
    outcome.newCommit && needsReviewRequest(comments, startedAt);
  output("new_commit", String(outcome.newCommit));
  output("request_review", String(wantsReview));

  summary(
    `Cloud fix Run on pull request #${pr} is done: ${outcome.why}. ` +
      `Ticket #${issue} is now ${outcome.status}.`,
  );
  if (outcome.newCommit && !wantsReview) {
    summary(
      "A /review was already asked for since the fix started, so this run does not.",
    );
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === "select") return select();
  if (mode === "settle") return settle();
  throw new Error(
    `usage: cloud-foreman-fix.ts <select|settle>, not ${String(mode)}`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
