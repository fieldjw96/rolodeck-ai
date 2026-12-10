/**
 * The cloud backup for Foreman's fix path.
 *
 * The laptop Foreman is still the thing that fixes a pull request: it ticks every minute, it
 * has a Run's whole worktree to hand, and it is unchanged by any of this. What it cannot do is
 * tick while the laptop is off, and a pull request whose CI went red at midnight then sits
 * there until somebody opens a lid. This module is the half of the backup that decides: given
 * what GitHub says about an open pull request and its Ticket, should a cloud Run be sent at it
 * now?
 *
 * Two hosts acting on one Ticket is the hazard, and the whole design is about that. They share
 * no state — no database, no lock file, nothing on disk the other can see — only what is on
 * GitHub:
 *
 * - `status:running` on the Ticket is the claim. Whichever host claims first, the other sees it
 *   and stays away. It is the only signal the cloud can read about a live laptop Run, whose
 *   existence otherwise lives in a state file on a machine that may be switched off.
 * - the {@link FIX_MARKER} comment is the attempt counter, and it is shared by construction:
 *   Foreman counts the same comments this does, so three attempts means three attempts whoever
 *   made them.
 * - the twenty minute wait is what keeps the cloud from racing the laptop at all. A laptop that
 *   is awake claims a broken pull request within a minute or two. Twenty minutes of nobody
 *   claiming it means nobody is going to.
 *
 * Everything here is pure. The `gh` calls live in `scripts/cloud-foreman-fix.ts`, and this file
 * is where the rules are, so `npm test` covers them rather than a `run:` block nobody can run
 * locally.
 */

import { z } from "zod";

/**
 * The check the review Gate posts for itself: the one check whose failure says nothing about
 * the code under it. `GATE_CHECK` in `fieldjw96/foreman/src/pulls.ts`, and the job id of
 * `.github/workflows/claude-review.yml`, which is also its check-run name.
 */
export const GATE_CHECK = "review";

/**
 * The marker Foreman writes into the comment that claims a Ticket for a fix Run, and counts
 * to decide a pull request has had enough attempts. `FIX_MARKER` in
 * `fieldjw96/foreman/src/tick.ts`. The cloud writes and counts the same string, which is what
 * makes the cap shared rather than two caps of three.
 */
export const FIX_MARKER = "<!-- foreman:fix-run -->";

/**
 * The login whose reviews count as the Gate's verdict. Foreman's `gateReviewer`, which
 * `foreman.config.json` leaves at its default, because the Gate posts its verdict with
 * `github.token`.
 */
export const GATE_REVIEWER = "github-actions";

/** `maxFixAttempts` in `fieldjw96/foreman/foreman.config.json`, counted across both hosts. */
export const MAX_FIX_ATTEMPTS = 3;

/**
 * How long a pull request must have needed a fix before the cloud takes it.
 *
 * This is the whole backup rule. Short enough that a laptop left off overnight does not strand
 * a branch until morning; long enough that a laptop which is merely busy — a tick in progress,
 * three Runs already out, a slot about to free — gets there first every time.
 */
export const BACKUP_DELAY_MINUTES = 20;

/** The Ticket labels, as `fieldjw96/foreman/src/labels.ts` defines them. */
export const STATUS = {
  draft: "status:draft",
  ready: "status:ready",
  running: "status:running",
  review: "status:review",
  needsHuman: "status:needs-human",
} as const;

export type Status = (typeof STATUS)[keyof typeof STATUS];

export const ALL_STATUSES: Status[] = Object.values(STATUS);

export function statusOf(labels: string[]): Status | null {
  return ALL_STATUSES.find((s) => labels.includes(s)) ?? null;
}

/**
 * A failing check, with when it finished.
 *
 * Foreman keeps failing checks as bare names, because it acts the moment it sees one and never
 * has to ask how old the failure is. The cloud does: the backup rule is a wait, and a wait
 * needs a clock. `completedAt` is the clock, and it is nullable because a status context posted
 * by something other than GitHub Actions has no such field.
 */
export type FailedCheck = { name: string; completedAt: string | null };

/**
 * An open pull request, reduced to the facts that decide whether a cloud Run should be sent
 * back to it. `OpenPullRequest` in `fieldjw96/foreman/src/pulls.ts`, minus the fields only the
 * laptop's merge and re-review paths use, plus the head commit the settle step compares
 * against.
 */
export type OpenPullRequest = {
  number: number;
  branch: string;
  baseBranch: string;
  headSha: string;
  /** The Ticket this closes, or null when it closes none. */
  issue: number | null;
  lastCommitAt: string;
  gateVerdict: "APPROVED" | "CHANGES_REQUESTED" | null;
  gateVerdictAt: string | null;
  failedChecks: FailedCheck[];
  /**
   * GitHub's own view of whether this branch still merges. UNKNOWN means it has not finished
   * working it out, and must never be read as either answer.
   */
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
};

export type PullRequestState = "needs-fix" | "waiting" | "ready-to-merge";

/** The issue a pull request closes, read from "Closes #N" in its body. */
export function closesIssue(body: string): number | null {
  const match = /\b(?:closes|fixes|resolves)\s+#(\d+)\b/i.exec(body);
  return match ? Number(match[1]) : null;
}

type RawReview = {
  author: { login: string } | null;
  state: string;
  submittedAt: string;
};

/**
 * The Gate's own latest verdict. Only APPROVED and CHANGES_REQUESTED are verdicts, so a
 * COMMENTED review neither approves nor blocks, and only the latest one counts.
 * `latestGateVerdict` in `fieldjw96/foreman/src/pulls.ts`.
 */
export function latestGateVerdict(
  reviews: RawReview[],
  gateLogin: string = GATE_REVIEWER,
): { state: "APPROVED" | "CHANGES_REQUESTED"; at: string } | null {
  const verdicts = reviews
    .filter((r) => r.author?.login === gateLogin)
    .filter((r) => r.state === "APPROVED" || r.state === "CHANGES_REQUESTED");
  const last = verdicts[verdicts.length - 1];
  if (last === undefined) return null;
  return {
    state: last.state as "APPROVED" | "CHANGES_REQUESTED",
    at: last.submittedAt,
  };
}

/** The failing checks that are statements about the code, which is all of them but the Gate's. */
export function codeChecks(pr: OpenPullRequest): FailedCheck[] {
  return pr.failedChecks.filter((check) => check.name !== GATE_CHECK);
}

/** Every failing check's name, in the order GitHub reported them. */
export function failedCheckNames(pr: OpenPullRequest): string[] {
  return pr.failedChecks.map((check) => check.name);
}

/**
 * Whether a Run should be sent back to a pull request. `classifyPullRequest` in
 * `fieldjw96/foreman/src/fix.ts`, ported rather than reimplemented: the cloud must reach the
 * same verdict as the laptop on the same pull request, or the two hosts disagree about what is
 * broken and the twenty minute wait protects nothing.
 *
 * The whole rule is one comparison: **is the complaint newer than the code?** A rejection or a
 * red check that predates the branch's latest commit has already been answered, and the pull
 * request is waiting on a re-review rather than on a fix.
 */
export function classifyPullRequest(
  pr: OpenPullRequest,
  now: Date = new Date(),
): PullRequestState {
  const committedAt = toMs(pr.lastCommitAt);

  /**
   * A conflict outranks everything. A pull request that no longer merges cannot land however
   * green its checks are or however warmly the Gate approved it, so it needs a Run whatever
   * else is true of it. UNKNOWN is GitHub still computing, and is never read as either answer.
   */
  if (pr.mergeable === "CONFLICTING") return "needs-fix";

  /**
   * The Gate's own check is not a statement about the code. It goes red when the reviewer
   * itself failed to finish, and exhausting its turn budget on a large diff is how that
   * actually happens. The remedy is another review, not a Run sent at code nobody has found
   * fault with: #132 was APPROVED and BLOCKED at once for exactly this reason, and the fix
   * budget went on rewriting code that was already right.
   */
  if (codeChecks(pr).length > 0) return "needs-fix";
  if (failedCheckNames(pr).includes(GATE_CHECK)) return "waiting";

  if (pr.gateVerdict === "CHANGES_REQUESTED") {
    // Strictly newer. A verdict landing in the same second as a commit is treated as already
    // answered, because the alternative is a Run that fixes what is already fixed.
    return verdictMs(pr) > committedAt ? "needs-fix" : "waiting";
  }

  if (pr.gateVerdict === "APPROVED") {
    // An approval older than the code it approves is not an approval of this code.
    return verdictMs(pr) >= committedAt ? "ready-to-merge" : "waiting";
  }

  // No verdict yet. Never treat silence as either approval or rejection: the review may still
  // be running, and a reviewer can fail for reasons that have nothing to do with the code.
  void now;
  return "waiting";
}

/**
 * When this pull request started needing a fix: the newest of the three things that can say it
 * does, so a fresh complaint restarts the wait rather than inheriting an old one's clock.
 * Returns null when it does not need a fix at all.
 *
 * The conflict is the awkward one. GitHub records no "became unmergeable at", so there is
 * nothing to read: the honest answer is the later of the two sides as they now stand, because
 * the conflict between *these* two commits cannot be older than the newer of them. That is why
 * the base branch's last commit is a parameter — it is the only part of this that is not on the
 * pull request itself.
 */
export function needsFixSince(
  pr: OpenPullRequest,
  baseLastCommitAt: string | null,
  now: Date = new Date(),
): string | null {
  if (classifyPullRequest(pr, now) !== "needs-fix") return null;

  const times: string[] = [];

  if (pr.mergeable === "CONFLICTING") {
    times.push(pr.lastCommitAt);
    if (baseLastCommitAt !== null) times.push(baseLastCommitAt);
  }

  for (const check of codeChecks(pr)) {
    // A check with no completedAt is a status context from something other than Actions. The
    // commit it is attached to is the earliest it can have been posted, and the later fallback
    // would be now, which would reset the clock on every tick and never let the backup fire.
    times.push(check.completedAt ?? pr.lastCommitAt);
  }

  if (
    pr.gateVerdict === "CHANGES_REQUESTED" &&
    pr.gateVerdictAt !== null &&
    verdictMs(pr) > toMs(pr.lastCommitAt)
  ) {
    times.push(pr.gateVerdictAt);
  }

  return newest(times);
}

/** How long, in whole minutes, a pull request has needed a fix. */
export function minutesWaited(since: string, now: Date = new Date()): number {
  return Math.floor((now.getTime() - toMs(since)) / 60_000);
}

/**
 * Whether the wait is up. Inclusive at the boundary: twenty minutes exactly is twenty minutes,
 * and a rule that needed twenty and one would fire on a fifteen minute schedule a quarter of an
 * hour late for no reason anyone could name.
 */
export function waitedLongEnough(
  since: string,
  now: Date = new Date(),
  minutes: number = BACKUP_DELAY_MINUTES,
): boolean {
  return now.getTime() - toMs(since) >= minutes * 60_000;
}

/**
 * How many fix Runs this Ticket has already had, counted from its comments. `countFailedAttempts`
 * in `fieldjw96/foreman/src/gh.ts`, with the marker fixed to this one.
 *
 * Counted from GitHub rather than from anything local, which is the only reason one cap can
 * cover two hosts: a comment the laptop wrote is a comment the cloud can see, and the reverse.
 */
export function countFixAttempts(comments: { body: string }[]): number {
  return comments.filter((c) => c.body.includes(FIX_MARKER)).length;
}

/** The Ticket a pull request closes, as much of it as a decision needs. */
export type FixTicket = {
  number: number;
  labels: string[];
  comments: { body: string }[];
};

export type FixCandidate = {
  pullRequest: OpenPullRequest;
  /** The Ticket, or null when there is no open issue with that number. */
  ticket: FixTicket | null;
  /** The base branch's last commit, for dating a conflict. Null when it could not be read. */
  baseLastCommitAt: string | null;
};

export type FixAction = "fix" | "skip" | "needs-human";

export type FixDecision = {
  action: FixAction;
  /** Why, in a clause that reads as the second half of "PR #12 ...". For the job log. */
  why: string;
  /** When it started needing a fix, when it does. */
  since: string | null;
  /** How many fix Runs it has already had, from either host. */
  attempts: number;
};

/**
 * The one decision: fix this pull request now, leave it for a human, or do nothing.
 *
 * The order of the tests is the interesting part, and it is deliberate:
 *
 * 1. A pull request with no Ticket is none of this system's business.
 * 2. A pull request that is not broken is not fixed, however long it has been open.
 * 3. `status:running` wins over everything below it. It is the laptop's claim, and the cloud
 *    stepping past it is the one failure that produces two Runs on one branch.
 * 4. `status:needs-human` likewise: a human has been asked, and asking again is not a fix.
 * 5. Then the wait, so a laptop that is merely slow is never raced.
 * 6. Then the cap, last of the three, because needs-human is a verdict and it should not be
 *    reached on the strength of a complaint that is two minutes old.
 */
export function decideFix(
  candidate: FixCandidate,
  now: Date = new Date(),
): FixDecision {
  const { pullRequest: pr, ticket } = candidate;
  const nothing = { since: null, attempts: 0 };

  if (pr.issue === null) {
    return { action: "skip", why: "closes no Ticket", ...nothing };
  }
  if (ticket === null) {
    return {
      action: "skip",
      why: `closes #${pr.issue}, which is not an open Ticket`,
      ...nothing,
    };
  }

  const state = classifyPullRequest(pr, now);
  if (state !== "needs-fix") {
    return { action: "skip", why: `is ${state}, not broken`, ...nothing };
  }

  const attempts = countFixAttempts(ticket.comments);
  const status = statusOf(ticket.labels);

  if (status === STATUS.running) {
    return {
      action: "skip",
      why: `#${ticket.number} is ${STATUS.running}: a Run already holds it`,
      since: null,
      attempts,
    };
  }
  if (status === STATUS.needsHuman) {
    return {
      action: "skip",
      why: `#${ticket.number} is ${STATUS.needsHuman}: a human has been asked`,
      since: null,
      attempts,
    };
  }

  const since = needsFixSince(pr, candidate.baseLastCommitAt, now);
  if (since === null) {
    // Unreachable: needsFixSince returns a time for everything classifyPullRequest calls
    // needs-fix. Skipping rather than throwing keeps one odd pull request from stopping the
    // whole sweep.
    return {
      action: "skip",
      why: "needs a fix, but for no datable reason",
      since,
      attempts,
    };
  }

  if (!waitedLongEnough(since, now)) {
    return {
      action: "skip",
      why:
        `has needed a fix for ${minutesWaited(since, now)} minute(s); ` +
        `the backup waits ${BACKUP_DELAY_MINUTES}`,
      since,
      attempts,
    };
  }

  if (attempts >= MAX_FIX_ATTEMPTS) {
    return {
      action: "needs-human",
      why: `has had ${attempts} fix Run(s) already, from either host`,
      since,
      attempts,
    };
  }

  return {
    action: "fix",
    why: `has needed a fix for ${minutesWaited(since, now)} minute(s) and nobody has taken it`,
    since,
    attempts,
  };
}

/**
 * The comment that claims the Ticket. The first line is the marker, and the second is Foreman's
 * own sentence, word for word, because a Ticket's history should not read as two different
 * systems depending on which host happened to be up.
 *
 * The note after it is the one addition: which host this was, and where its log is. Nothing
 * else on the Ticket says so, and "why did this Run have no worktree on the laptop" is a
 * question somebody will eventually ask.
 *
 * It says why from {@link codeChecks} rather than from every failing check, for the reason
 * {@link classifyPullRequest} gives: the Gate's own check is not a statement about the code,
 * and a Ticket's history that reads "checks are red (review)" names the one check a Run can do
 * nothing about. When the Gate's check is the only red one, this is a rejection being fixed and
 * the sentence says so.
 */
export function claimComment(
  pr: OpenPullRequest,
  runUrl: string | null = null,
): string {
  const names = codeChecks(pr).map((check) => check.name);
  const why =
    pr.mergeable === "CONFLICTING"
      ? "it no longer merges into the base branch."
      : names.length > 0
        ? `checks are red (${names.join(", ")}).`
        : "the review Gate asked for changes.";

  const lines = [
    FIX_MARKER,
    `Sending a Run back to pull request #${pr.number}: ${why}`,
  ];
  if (runUrl !== null) {
    lines.push(
      "",
      `_This is the cloud backup: nothing had claimed it within ${BACKUP_DELAY_MINUTES} ` +
        `minutes. Run: ${runUrl}_`,
    );
  }
  return lines.join("\n");
}

export type FixContext = {
  repo: string;
  /** The pull request to fix. The branch, the conflict and the red checks are read off it. */
  pullRequest: OpenPullRequest;
  /** The Ticket it closes. Separate from the pull request, whose `issue` is nullable. */
  issue: number;
  findings: string;
  /**
   * The tail of the failing log, or "" when there is none to show. Printed only alongside a
   * red code check, so a log fetched for the Gate's own check says nothing in the brief.
   */
  checkLog: string;
};

/**
 * A Run sent back to a pull request the Gate rejected, or whose checks went red. `buildFixPrompt`
 * in `fieldjw96/foreman/src/prompt.ts`, ported so that a cloud fix Run is told the same thing a
 * laptop one is: push to the existing branch, never open a second pull request, fix the cause.
 *
 * Two things differ, and both are about where it runs. The worktree is a GitHub Actions runner
 * rather than local disk, and the `/review` comment does not need Foreman's MSYS_NO_PATHCONV
 * warning, which exists because Git Bash on Windows rewrites a leading slash into a path.
 *
 * One thing differs in the signature. Foreman is handed the branch, the conflict and the red
 * check names as separate arguments; this takes the pull request and reads all three off it,
 * so the brief's "these required checks are red" can only ever name {@link codeChecks}. The
 * Gate's own check must not appear there — nothing a Run can do to the code clears it — and a
 * caller that had to remember to filter would eventually forget.
 */
export function buildFixPrompt(context: FixContext): string {
  const pr = context.pullRequest;
  const failedChecks = codeChecks(pr).map((check) => check.name);
  const lines = [
    `Pull request #${pr.number} in ${context.repo} needs fixing. It is on branch`,
    `"${pr.branch}" and closes issue #${context.issue}.`,
    "",
    "You are in a checkout of that branch on a GitHub Actions runner, with the work already",
    "on it. You are fixing it, not starting again.",
    "",
  ];

  if (pr.mergeable === "CONFLICTING") {
    lines.push(
      `This branch no longer merges into "${pr.baseBranch}". Resolving that is the first`,
      "job and possibly the only one. The job that started you checked this branch out with",
      `its whole history, so origin/${pr.baseBranch} is already here and needs no fetch:`,
      "",
      `  git merge origin/${pr.baseBranch}`,
      "",
      "Resolve every conflict by keeping both sides' intent rather than taking one wholesale.",
      "Two Tickets adding a line each to the same list is the common case, and the answer is",
      "almost always both lines.",
      "",
      "If db/migrations/meta/_journal.json conflicts, do not hand-merge it: take the base",
      "branch's copy, then re-run the repo's migration generator so the journal and the SQL",
      "files agree. A journal that disagrees with the files beside it fails CI in a way that",
      "reads as a broken migration rather than a bad merge.",
      "",
    );
  }

  if (failedChecks.length > 0) {
    lines.push(
      `These required checks are red: ${failedChecks.join(", ")}.`,
      "",
    );
    if (context.checkLog !== "") {
      lines.push(
        "The tail of the failing log:",
        "",
        "```",
        context.checkLog,
        "```",
        "",
      );
    }
  }

  if (context.findings !== "") {
    lines.push("The review Gate asked for changes:", "", context.findings, "");
  }

  lines.push(
    "Do this:",
    `1. Read the issue with: gh issue view ${context.issue} --repo ${context.repo}`,
    "2. Read the findings above and the code they point at before changing anything.",
    "3. Fix the cause rather than the symptom. If a finding is wrong, say so in a pull",
    "   request comment with your reasoning instead of changing correct code.",
    "4. Commit and push to the existing branch as soon as the fix stands up, before you run",
    "   anything that takes minutes. Do not open a second pull request.",
    "5. Run the repo's own checks, including the formatter, and get them passing, pushing as",
    "   you go.",
    `6. Request a fresh review on pull request #${pr.number}. The comment body must`,
    '   be exactly "/review" and nothing else, because the workflow matches on the comment',
    '   *starting* with it: prose that merely ends with "/review" is ignored, and the pull',
    "   request then waits for a review that will never run. Post it with:",
    "",
    `     gh pr comment ${pr.number} --repo ${context.repo} --body "/review"`,
    "",
    "   Post it yourself even though this workflow has a step that can post it too. That step",
    "   uses the workflow's own token, and GitHub does not start a workflow run from an event",
    "   that token caused, so your comment is the one that actually reaches the Gate.",
    "",
    "Rules:",
    "- Do not merge. A human or the merge rules decide that.",
    "- Do not edit the issue's labels. The workflow that started you owns them.",
    "- Do not force-push in a way that discards commits you did not write.",
    "- Do not write secrets into any file. They are in your environment already.",
    "- Do not run the repo's browser or end-to-end suites here when CI runs them on the pull",
    "  request. CI is the authority on those and a red one comes back as another fix Run. Run",
    "  the fast checks: types, lint, format, unit tests.",
    "",
    "Pushing to the branch is what marks this Run as finished. Your time is limited and the",
    "runner is taken away when it runs out, so push early: work that exists only in this",
    "checkout is lost when the job ends.",
  );

  return lines.join("\n");
}

export type FixConclusion = "success" | "failure" | "cancelled" | "skipped";

export type SettleOutcome = {
  status: Status;
  /** Whether the branch moved while the fix Run held it. */
  newCommit: boolean;
  why: string;
};

/**
 * Where the Ticket is left when the fix Run ends.
 *
 * There is one answer, `status:review`, and that is the point of writing it as a function: a
 * fix Run that pushed and a fix Run that died both leave a pull request for the Gate and the
 * merge rules to deal with, and neither leaves the Ticket at `status:running`, which is the
 * label that would keep every later tick — on both hosts — away from it for good.
 *
 * Attempts are not counted here. They are counted from the {@link FIX_MARKER} comment the claim
 * wrote, which is already on the Ticket whatever happened next, so a Run that is killed without
 * getting to this point still costs an attempt.
 */
export function settleOutcome(input: {
  headBefore: string;
  headAfter: string | null;
  conclusion: FixConclusion;
}): SettleOutcome {
  const newCommit =
    input.headAfter !== null && input.headAfter !== input.headBefore;

  if (newCommit) {
    return {
      status: STATUS.review,
      newCommit,
      why: `the fix pushed ${input.headAfter?.slice(0, 7)}`,
    };
  }

  return {
    status: STATUS.review,
    newCommit,
    why: WHY_NOTHING[input.conclusion],
  };
}

/**
 * Why nothing was pushed, in the words the Ticket and the job summary get. `success` means the
 * fix job's steps all exited zero, which is not the same as the fix having worked: the agent
 * step does not fail the job, because what settles a Ticket is whether the branch moved rather
 * than what a step's exit code was.
 */
const WHY_NOTHING: Record<FixConclusion, string> = {
  success: "the fix Run finished without pushing anything",
  failure: "the fix Run failed without pushing anything",
  cancelled: "the fix Run was cancelled without pushing anything",
  skipped: "no fix Run started",
};

/**
 * Whether a `/review` still has to be asked for. True when nothing has asked since the fix Run
 * started, matching `.github/workflows/claude-review.yml`, which fires on a comment *starting*
 * with `/review` and ignores anything else.
 */
export function needsReviewRequest(
  comments: { body: string; createdAt: string }[],
  since: string,
): boolean {
  return !comments.some(
    (c) => c.body.startsWith("/review") && toMs(c.createdAt) >= toMs(since),
  );
}

/**
 * `gh pr list --json ...` for the fields this needs. Scraped data is hostile and so is anything
 * from a boundary this code does not own: a field GitHub renames should fail here, naming
 * itself, rather than turn into an undefined that reads as "nothing is broken".
 */
const rollupEntrySchema = z.looseObject({
  name: z.string().nullish(),
  context: z.string().nullish(),
  conclusion: z.string().nullish(),
  state: z.string().nullish(),
  completedAt: z.string().nullish(),
});

export const pullRequestRowSchema = z.looseObject({
  number: z.number().int().positive(),
  headRefName: z.string(),
  headRefOid: z.string(),
  baseRefName: z.string(),
  body: z.string().nullish(),
  commits: z.array(z.looseObject({ committedDate: z.string() })).nullish(),
  reviews: z
    .array(
      z.looseObject({
        author: z.looseObject({ login: z.string() }).nullish(),
        state: z.string(),
        submittedAt: z.string(),
      }),
    )
    .nullish(),
  statusCheckRollup: z.array(rollupEntrySchema).nullish(),
  mergeable: z.string().nullish(),
});

export type PullRequestRow = z.infer<typeof pullRequestRowSchema>;

/**
 * The check-run conclusions that mean a check is red.
 *
 * `FAILURE` alone is not enough, and the case it misses is the one this whole workflow exists
 * for: a job that hangs does not fail, it is stopped. GitHub reports that as `CANCELLED` when
 * `timeout-minutes` or a human cuts it off, and as `TIMED_OUT` when the run hits GitHub's own
 * limit. A CI run that hung at midnight therefore concluded in neither of those, and the
 * overnight pull request the backup is for was the one it classified as `waiting` and left
 * alone until somebody opened a lid.
 *
 * These three are exactly the set `.github/workflows/claude-review.yml` selects on, and the
 * agreement matters more than completeness: the Gate refuses to review a pull request whose
 * other checks are red by this rule and tells it to comment `/review` once they are fixed, so
 * every conclusion the Gate calls red has to be one this path will send a Run at, or the pull
 * request waits forever on a review that will not happen. `ACTION_REQUIRED` and
 * `STARTUP_FAILURE` are deliberately absent for the same reason read the other way: the Gate
 * reviews straight through them, and neither describes something a Run can push a commit to
 * fix.
 */
export const FAILED_CONCLUSIONS: readonly string[] = [
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
];

/**
 * The status-context states that are not red: passing, or not finished. Anything else — `ERROR`
 * as well as `FAILURE` — is a failure, which is how `claude-review.yml` buckets a context too.
 * A context is read by exclusion rather than by a list of bad states because its vocabulary
 * belongs to whatever posted it, so the states worth naming are the few that mean "no
 * complaint".
 */
const UNFAILED_CONTEXT_STATES: readonly string[] = [
  "SUCCESS",
  "PENDING",
  "EXPECTED",
];

/**
 * Whether one `statusCheckRollup` entry is red.
 *
 * A CheckRun reports `conclusion`; a status context from anything other than GitHub Actions
 * reports `state` instead. `conclusion` is read first because it is the field only a CheckRun
 * has, and an unfinished CheckRun carries it as `""` or null rather than as a verdict, which
 * leaves it correctly unred.
 */
export function isFailedCheck(entry: {
  conclusion?: string | null;
  state?: string | null;
}): boolean {
  const conclusion = entry.conclusion ?? "";
  if (conclusion !== "") return FAILED_CONCLUSIONS.includes(conclusion);

  const state = entry.state ?? "";
  if (state !== "") return !UNFAILED_CONTEXT_STATES.includes(state);

  return false;
}

const EPOCH = new Date(0).toISOString();

/** One `gh pr list` row, reduced to {@link OpenPullRequest}. */
export function toPullRequest(
  row: PullRequestRow,
  gateLogin: string = GATE_REVIEWER,
): OpenPullRequest {
  const verdict = latestGateVerdict(
    (row.reviews ?? []).map((r) => ({
      author: r.author ? { login: r.author.login } : null,
      state: r.state,
      submittedAt: r.submittedAt,
    })),
    gateLogin,
  );
  const commits = row.commits ?? [];

  return {
    number: row.number,
    branch: row.headRefName,
    baseBranch: row.baseRefName,
    headSha: row.headRefOid,
    issue: closesIssue(row.body ?? ""),
    lastCommitAt: commits[commits.length - 1]?.committedDate ?? EPOCH,
    gateVerdict: verdict?.state ?? null,
    gateVerdictAt: verdict?.at ?? null,
    failedChecks: (row.statusCheckRollup ?? [])
      // Red by {@link isFailedCheck}, which covers both shapes an entry comes in and every
      // conclusion the Gate reads as red. The Gate's own check is red the same way as any
      // other, so the name is what distinguishes it, in `codeChecks`.
      .filter((check) => isFailedCheck(check))
      .map((check) => ({
        name: check.name ?? check.context ?? "unnamed",
        completedAt: check.completedAt ?? null,
      })),
    mergeable:
      row.mergeable === "MERGEABLE" || row.mergeable === "CONFLICTING"
        ? row.mergeable
        : "UNKNOWN",
  };
}

/** The pull requests to consider, lowest number first, as Foreman takes them. */
export function orderCandidates(pulls: OpenPullRequest[]): OpenPullRequest[] {
  return [...pulls]
    .filter((pr) => pr.issue !== null)
    .sort((a, b) => a.number - b.number);
}

/** An unparseable date is treated as the epoch, which is older than anything and acts. */
function toMs(value: string): number {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function verdictMs(pr: OpenPullRequest): number {
  return pr.gateVerdictAt === null ? 0 : toMs(pr.gateVerdictAt);
}

function newest(times: string[]): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const time of times) {
    const ms = toMs(time);
    if (ms > bestMs) {
      bestMs = ms;
      best = time;
    }
  }
  return best;
}
