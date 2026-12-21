/**
 * The cloud backup for the laptop Foreman's fix path: the half that decides.
 *
 * Ticket #527, which supersedes #497 and its unmerged pull request #507. The laptop supervisor
 * (`fieldjw96/foreman`) is unchanged and is still the thing that sends a Run back to a pull
 * request whose CI went red, whose review asked for changes, or which stopped merging into
 * `main`. What it cannot do is tick while the laptop is off, and a pull request that broke at
 * midnight then sits there until somebody opens a lid.
 *
 * The two hosts share no state — no lock, no database, nothing on disk the other can see — only
 * what is on GitHub:
 *
 * - `status:running` on the Ticket is the claim. Whichever host writes it first, the other sees
 *   it and stays away. It is the only signal the cloud can read about a live laptop Run, which
 *   otherwise exists only in a state file on a machine that may be switched off.
 * - the {@link FIX_MARKER} comment is the attempt counter, shared by construction: foreman
 *   counts the same comments this does, so three attempts means three attempts whoever made
 *   them, and the fourth asks for a human.
 * - the twenty minute wait ({@link NEEDS_FIX_FOR_MINUTES}) is what keeps the cloud from racing
 *   the laptop at all.
 *
 * Everything here is pure, and the `gh` calls live in `scripts/cloud-foreman-fix.ts`, for the
 * reason `lib/foreman/cloud-build.ts` gives: a rule that can only be observed by letting it
 * loose on the live queue is a rule nobody can change with any confidence.
 */

import { z } from "zod";

import {
  FIX_MARKER,
  GATE_CHECK,
  MAX_FIX_ATTEMPTS,
  NEEDS_FIX_FOR_MINUTES,
  isGateReviewer,
} from "./config";
import { ageMinutes, type ClaimVerdict } from "./decide";
import { STATUS, statusOf, type Status } from "./labels";

/**
 * A failing check, with when it finished.
 *
 * Foreman keeps failing checks as bare names, because it acts the moment it sees one and never
 * has to ask how old the failure is. The cloud does: the backup rule is a wait, and a wait needs
 * a clock. `completedAt` is nullable because a status context posted by something other than
 * GitHub Actions has no such field.
 */
export type FailedCheck = { name: string; completedAt: string | null };

/**
 * An open pull request, reduced to the facts that decide whether a cloud Run should be sent back
 * to it. `OpenPullRequest` in foreman's `src/pulls.ts`, minus the fields only the laptop's merge
 * and re-review paths use, plus the head commit the settle step compares against.
 */
export type OpenPullRequest = {
  number: number;
  branch: string;
  baseBranch: string;
  headSha: string;
  /** The Ticket this closes, or `null` when it closes none. */
  issue: number | null;
  lastCommitAt: string;
  gateVerdict: "APPROVED" | "CHANGES_REQUESTED" | null;
  gateVerdictAt: string | null;
  failedChecks: FailedCheck[];
  /**
   * GitHub's own view of whether this branch still merges. `UNKNOWN` means it has not finished
   * working it out, and must never be read as either answer.
   */
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
};

export type PullRequestState = "needs-fix" | "waiting" | "ready-to-merge";

/**
 * The Ticket a pull request closes, read from its body.
 *
 * Every keyword GitHub itself closes an issue on, in the spelling `claude-review.yml`'s "Fetch
 * the Ticket" step uses: `close[sd]?`, `fix(e[sd])?`, `resolve[sd]?`, case-insensitive. A
 * narrower regex was a Gate finding on #507 — a pull request whose body says "Fixes #512" is one
 * GitHub will close that Ticket for, so a backup that reads only "Closes" would leave it out of
 * the system entirely.
 */
export function closesIssue(body: string): number | null {
  const match = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/i.exec(
    body,
  );
  return match?.[1] === undefined ? null : Number(match[1]);
}

type RawReview = {
  author: { login: string } | null;
  state: string;
  submittedAt: string;
};

/**
 * The Gate's own latest verdict. `latestGateVerdict` in foreman's `src/pulls.ts`: only
 * `APPROVED` and `CHANGES_REQUESTED` are verdicts, so a `COMMENTED` review neither approves nor
 * blocks, and only the latest one counts.
 *
 * The author test is {@link isGateReviewer}, not an equality against `"github-actions"`. See the
 * comment there: the Gate posts with `GITHUB_TOKEN`, so its reviews are authored by
 * `github-actions[bot]`, and the equality found no verdict on any pull request.
 */
export function latestGateVerdict(
  reviews: RawReview[],
): { state: "APPROVED" | "CHANGES_REQUESTED"; at: string } | null {
  const verdicts = reviews.filter(
    (review) =>
      isGateReviewer(review.author?.login) &&
      (review.state === "APPROVED" || review.state === "CHANGES_REQUESTED"),
  );
  const last = verdicts[verdicts.length - 1];
  if (last === undefined) return null;
  return {
    state: last.state as "APPROVED" | "CHANGES_REQUESTED",
    at: last.submittedAt,
  };
}

/**
 * The failing checks that are statements about the code, which is all of them but the Gate's.
 *
 * Everything that names a failing check to a human or to an agent goes through here. Naming the
 * Gate's own `review` check as something to fix was a Gate finding on #507 twice over — in the
 * claim comment and in the fix prompt — because nothing a Run can push clears it.
 */
export function codeChecks(pullRequest: OpenPullRequest): FailedCheck[] {
  return pullRequest.failedChecks.filter((check) => check.name !== GATE_CHECK);
}

/** Whether the Gate's own check is among the red ones. */
export function gateCheckIsRed(pullRequest: OpenPullRequest): boolean {
  return pullRequest.failedChecks.some((check) => check.name === GATE_CHECK);
}

/**
 * Whether the Gate's rejection is about the code as it now stands.
 *
 * Strictly newer than the last commit, the same comparison {@link classifyPullRequest} makes, and
 * the reason the fix prompt is given findings at all only in that case: handing a Run an old,
 * already-answered rejection sends it to change code that was changed in response to it. A Gate
 * nit on #507.
 */
export function gateRejectionIsCurrent(pullRequest: OpenPullRequest): boolean {
  return (
    pullRequest.gateVerdict === "CHANGES_REQUESTED" &&
    verdictMs(pullRequest) > toMs(pullRequest.lastCommitAt)
  );
}

/**
 * Whether a Run should be sent back to a pull request. `classifyPullRequest` in foreman's
 * `src/fix.ts`, ported rather than reimagined: the cloud must reach the same verdict as the
 * laptop on the same pull request, or the two hosts disagree about what is broken and the twenty
 * minute wait protects nothing.
 *
 * The whole rule is one comparison: **is the complaint newer than the code?** A rejection or a
 * red check that predates the branch's latest commit has already been answered, and the pull
 * request is waiting on a re-review rather than on a fix.
 */
export function classifyPullRequest(
  pullRequest: OpenPullRequest,
): PullRequestState {
  const committedAt = toMs(pullRequest.lastCommitAt);

  // A conflict outranks everything. A pull request that no longer merges cannot land however
  // green its checks are or however warmly the Gate approved it, so it needs a Run whatever else
  // is true of it. `UNKNOWN` is GitHub still computing, and is never read as either answer.
  if (pullRequest.mergeable === "CONFLICTING") return "needs-fix";

  // A red check is always about the current head: GitHub attaches it to the commit. The Gate's
  // own is the exception that is not about the code at all — rolodeck-ai#132 was APPROVED and
  // BLOCKED at once by a reviewer that ran out of turns, and the Ticket's whole fix budget went
  // on rewriting code that was already right.
  if (codeChecks(pullRequest).length > 0) return "needs-fix";
  if (gateCheckIsRed(pullRequest)) return "waiting";

  if (pullRequest.gateVerdict === "CHANGES_REQUESTED") {
    // Strictly newer. A verdict landing in the same second as a commit is treated as already
    // answered, because the alternative is a Run that fixes what is already fixed.
    return verdictMs(pullRequest) > committedAt ? "needs-fix" : "waiting";
  }

  if (pullRequest.gateVerdict === "APPROVED") {
    // An approval older than the code it approves is not an approval of this code.
    return verdictMs(pullRequest) >= committedAt ? "ready-to-merge" : "waiting";
  }

  // No verdict yet. Never read silence as either approval or rejection: the review may still be
  // running, and a reviewer can fail for reasons that have nothing to do with the code.
  return "waiting";
}

/**
 * When this pull request started needing a fix: the newest of the three things that can say it
 * does, so a fresh complaint restarts the wait rather than inheriting an older one's clock.
 * `null` when it does not need a fix at all.
 *
 * The conflict is the awkward one. GitHub records no "became unmergeable at", so there is nothing
 * to read: the honest answer is the later of the two sides as they now stand, because the
 * conflict between *these* two commits cannot be older than the newer of them. That is why the
 * base branch's last commit is a parameter — it is the only part of this that is not on the pull
 * request itself.
 */
export function needsFixSince(
  pullRequest: OpenPullRequest,
  baseLastCommitAt: string | null,
): string | null {
  if (classifyPullRequest(pullRequest) !== "needs-fix") return null;

  const times: string[] = [];

  if (pullRequest.mergeable === "CONFLICTING") {
    times.push(pullRequest.lastCommitAt);
    if (baseLastCommitAt !== null) times.push(baseLastCommitAt);
  }

  for (const check of codeChecks(pullRequest)) {
    // A check with no `completedAt` is a status context from something other than Actions. The
    // commit it hangs off is the earliest it can have been posted, and the other candidate would
    // be now, which resets the clock on every sweep and lets the backup never fire.
    times.push(check.completedAt ?? pullRequest.lastCommitAt);
  }

  if (
    gateRejectionIsCurrent(pullRequest) &&
    pullRequest.gateVerdictAt !== null
  ) {
    times.push(pullRequest.gateVerdictAt);
  }

  return newest(times);
}

/** How long, in whole minutes, a pull request has needed a fix. */
export function minutesWaited(since: string, now: Date): number {
  return Math.floor(ageMinutes(new Date(toMs(since)), now));
}

/**
 * Whether the wait is up. Inclusive at the boundary, as {@link readyLongEnough} is for the build:
 * twenty minutes exactly is twenty minutes, and a rule needing twenty and one would fire a
 * quarter of an hour late on a fifteen minute schedule for no reason anyone could name.
 */
export function waitedLongEnough(
  since: string,
  now: Date,
  minutes: number = NEEDS_FIX_FOR_MINUTES,
): boolean {
  return now.getTime() - toMs(since) >= minutes * 60_000;
}

/**
 * How many fix Runs this Ticket has already had. `countFailedAttempts` in foreman's `src/gh.ts`,
 * with the marker fixed to {@link FIX_MARKER}.
 *
 * Counted from GitHub rather than from anything local, which is the only reason one cap can cover
 * two hosts.
 */
export function countFixAttempts(comments: { body: string }[]): number {
  return comments.filter((comment) => comment.body.includes(FIX_MARKER)).length;
}

/** The Ticket a pull request closes, as much of it as a decision needs. */
export type FixTicket = {
  number: number;
  labels: string[];
  comments: { body: string }[];
};

export type FixCandidate = {
  pullRequest: OpenPullRequest;
  /** The Ticket, or `null` when there is no open issue with that number. */
  ticket: FixTicket | null;
  /** The base branch's last commit, for dating a conflict. `null` when it could not be read. */
  baseLastCommitAt: string | null;
};

export type FixAction = "fix" | "skip" | "needs-human";

export type FixDecision = {
  action: FixAction;
  /** Why, as the second half of a sentence beginning "PR #12 ...". For the job log. */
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
 * 3. `status:running` wins over everything below it. It is the other host's claim, and stepping
 *    past it is the one failure that produces two Runs on one branch.
 * 4. `status:needs-human` likewise: a human has been asked, and asking again is not a fix.
 * 5. Then the wait, so a laptop that is merely slow is never raced.
 * 6. Then the cap, last of the three, because `status:needs-human` is a verdict and should not be
 *    reached on the strength of a complaint two minutes old.
 */
export function decideFix(candidate: FixCandidate, now: Date): FixDecision {
  const { pullRequest, ticket } = candidate;
  const nothing = { since: null, attempts: 0 };

  if (pullRequest.issue === null) {
    return { action: "skip", why: "closes no Ticket", ...nothing };
  }
  if (ticket === null) {
    return {
      action: "skip",
      why: `closes #${pullRequest.issue}, which is not an open Ticket`,
      ...nothing,
    };
  }

  const state = classifyPullRequest(pullRequest);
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

  const since = needsFixSince(pullRequest, candidate.baseLastCommitAt);
  if (since === null) {
    // Unreachable: `needsFixSince` dates everything `classifyPullRequest` calls needs-fix.
    // Skipping rather than throwing keeps one odd pull request from stopping the whole sweep.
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
        `the backup waits ${NEEDS_FIX_FOR_MINUTES}`,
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
 * The comment that claims the Ticket. The first line is the marker both hosts count, and the
 * second is foreman's own sentence from `src/tick.ts`, word for word, because a Ticket's history
 * should not read as two different systems depending on which host happened to be up.
 *
 * The note after it is the one addition: which host this was and where its log is. Nothing else
 * on the Ticket says so, and "why did this Run leave no worktree on the laptop" is a question
 * somebody will eventually ask.
 *
 * The red checks it names come from {@link codeChecks}, never from every failing check: a history
 * reading "checks are red (review)" names the one check no Run can do anything about, and when
 * the Gate's check is the only red one this is a rejection being fixed and the sentence says so.
 */
export function claimComment(
  pullRequest: OpenPullRequest,
  runUrl: string | null,
): string {
  const names = codeChecks(pullRequest).map((check) => check.name);
  const why =
    pullRequest.mergeable === "CONFLICTING"
      ? "it no longer merges into the base branch."
      : names.length > 0
        ? `checks are red (${names.join(", ")}).`
        : "the review Gate asked for changes.";

  const lines = [
    FIX_MARKER,
    `Sending a Run back to pull request #${pullRequest.number}: ${why}`,
  ];
  if (runUrl !== null) {
    lines.push(
      "",
      `_This is the cloud backup: nothing had claimed it within ${NEEDS_FIX_FOR_MINUTES} minutes. Run: ${runUrl}_`,
    );
  }
  return lines.join("\n");
}

/**
 * Whether the claim this run just made is really this run's. `claimVerdict` in
 * `lib/foreman/decide.ts` is the original, and `pickAndClaim` in `lib/foreman/cloud-build.ts` the
 * pattern: write the claim, then read it back, because labels are not a compare-and-swap.
 *
 * It was the Gate's finding on #507 of 16 December that the fix path had no equivalent, and the
 * consequence is worse here than for a build. Two hosts that both build a Ticket open two pull
 * requests, which is visible and recoverable. Two hosts that both fix one push to the *same
 * branch*, and the second push either fails on a non-fast-forward or quietly reverts the first.
 *
 * Three signals, two of them independent of the labels:
 *
 * - the Ticket is still `status:running`. Something that moved it has decided this Run is not
 *   happening.
 * - no fix marker appeared beyond this run's own. The count is taken before the claim comment is
 *   posted and compared with the count after, so exactly one new marker is this run's and two are
 *   another host claiming in the same window.
 * - the pull request's head is still the commit this run claimed. The other host's Run pushes to
 *   that branch, so a moved head is somebody else's work already landing.
 *
 * What it cannot catch, and the PR body says so plainly: two hosts that both read the Ticket
 * before either wrote to it. Both then see two markers and both back off, which is safe but
 * leaves the Ticket at `status:running` until the laptop's own Run settles it. Re-reading narrows
 * the window to one round trip; nothing GitHub offers would close it.
 */
export function fixClaimVerdict(claim: {
  labels: string[];
  /** Fix markers on the Ticket before this run commented. */
  markersBefore: number;
  /** Fix markers on the Ticket now, including this run's own. */
  markersAfter: number;
  /** The head commit this run claimed. */
  claimedHead: string;
  /** The head commit now, or `null` when the pull request could not be re-read. */
  headNow: string | null;
}): ClaimVerdict {
  if (!claim.labels.includes(STATUS.running)) {
    return {
      held: false,
      why: `the Ticket is no longer ${STATUS.running}; something else moved it`,
    };
  }
  if (claim.markersAfter > claim.markersBefore + 1) {
    return {
      held: false,
      why: `${claim.markersAfter - claim.markersBefore} fix-run markers appeared where this run posted one, so another host claimed it in the same window`,
    };
  }
  if (claim.headNow !== null && claim.headNow !== claim.claimedHead) {
    return {
      held: false,
      why: `the pull request's head moved from ${claim.claimedHead.slice(0, 7)} to ${claim.headNow.slice(0, 7)}, so another host is already pushing to the branch`,
    };
  }
  return { held: true };
}

export type FixContext = {
  repo: string;
  /** The pull request to fix. The branch, the conflict and the red checks are read off it. */
  pullRequest: OpenPullRequest;
  /** The Ticket it closes. Separate from the pull request, whose `issue` is nullable. */
  issue: number;
  /**
   * What the Gate objected to. Passed in only when {@link gateRejectionIsCurrent}, so a Run is
   * never handed a rejection the branch has already answered.
   */
  findings: string;
  /**
   * The tail of the failing log, or `""` when there is none. Printed only alongside a red code
   * check, so a log read for the Gate's own check says nothing in the brief.
   */
  checkLog: string;
};

/**
 * A Run sent back to a pull request the Gate rejected, or whose checks went red. `buildFixPrompt`
 * in foreman's `src/prompt.ts`, ported so a cloud fix Run is told what a laptop one is told: push
 * to the existing branch, never open a second pull request, fix the cause.
 *
 * Three things differ, and all three are about where it runs.
 *
 * - The worktree is a GitHub Actions runner rather than local disk, and the checkout already has
 *   every branch, so the conflict instructions need no `git fetch`.
 * - Foreman's step 6 asks the Run to post `/review` itself, with an `MSYS_NO_PATHCONV` warning
 *   that exists because Git Bash on Windows rewrites a leading slash into a path. Here the settle
 *   job dispatches `claude-review.yml` instead — see CLAUDE.md on why a `/review` comment is the
 *   wrong mechanism from inside Actions — so the Run is told not to ask, and told why.
 * - The failing check names come from {@link codeChecks} by construction rather than from an
 *   argument a caller has to remember to filter.
 */
export function buildFixPrompt(context: FixContext): string {
  const pullRequest = context.pullRequest;
  const failedChecks = codeChecks(pullRequest).map((check) => check.name);
  const lines = [
    `Pull request #${pullRequest.number} in ${context.repo} needs fixing. It is on branch`,
    `"${pullRequest.branch}" and closes issue #${context.issue}.`,
    "",
    "You are in a checkout of that branch on a GitHub Actions runner, with the work already",
    "on it. You are fixing it, not starting again.",
    "",
  ];

  if (pullRequest.mergeable === "CONFLICTING") {
    lines.push(
      `This branch no longer merges into "${pullRequest.baseBranch}". Resolving that is the first`,
      "job and possibly the only one. The job that started you checked this branch out with its",
      `whole history, so origin/${pullRequest.baseBranch} is already here and needs no fetch:`,
      "",
      `  git merge origin/${pullRequest.baseBranch}`,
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
    "6. Do not ask for a review yourself. The job that started you dispatches the review Gate",
    "   once it sees your commit on the branch, and a second request would run the Gate twice",
    "   on the same head.",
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

/** GitHub's four job results, as `needs.<job>.result` reports them. */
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
 * There is one answer, `status:review`, and that is the point of writing it as a function: a fix
 * Run that pushed and a fix Run that died both leave a pull request for the Gate and the merge
 * rules to deal with, and neither may leave the Ticket at `status:running`, which is the label
 * that would keep every later tick on both hosts away from it for good. Foreman does the same
 * when a fix cannot start — `setStatus(..., STATUS.review, ...)` in its `src/tick.ts` catch.
 *
 * Attempts are not counted here. They are counted from the {@link FIX_MARKER} comment the claim
 * wrote, which is on the Ticket whatever happened next, so a Run killed before reaching this
 * point still costs an attempt.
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
 * Why nothing was pushed, in the words the job summary gets. `success` means the fix job's steps
 * all exited zero, which is not the same as the fix having worked: what settles a Ticket is
 * whether the branch moved, not what a step's exit code was.
 */
const WHY_NOTHING: Record<FixConclusion, string> = {
  success: "the fix Run finished without pushing anything",
  failure: "the fix Run failed without pushing anything",
  cancelled: "the fix Run was cancelled or timed out without pushing anything",
  skipped: "no fix Run started",
};

/**
 * Whether the Gate still has to be asked for a fresh review.
 *
 * False when something already asked since this Run started, so a Run that posted `/review`
 * against the prompt's instruction does not get a second review dispatched on top of it.
 * `claude-review.yml` matches a comment *starting* with `/review` and ignores anything else,
 * which is the test used here too.
 */
export function needsReviewRequest(
  comments: { body: string; createdAt: string }[],
  since: string,
): boolean {
  return !comments.some(
    (comment) =>
      comment.body.startsWith("/review") &&
      toMs(comment.createdAt) >= toMs(since),
  );
}

/**
 * The check-run conclusions that mean a check is red.
 *
 * `FAILURE` alone is not enough, and the case it misses is the one this workflow exists for: a job
 * that hangs does not fail, it is stopped. GitHub reports that as `CANCELLED` when
 * `timeout-minutes` or a human cuts it off, and `TIMED_OUT` when the run hits GitHub's own limit.
 * Reading only `FAILURE` — a Gate finding on #507 — classified the overnight pull request this
 * backup exists for as `waiting` and left it alone.
 *
 * These three are exactly the set `.github/workflows/claude-review.yml` selects on, and the
 * agreement matters more than completeness: the Gate refuses to review a pull request whose other
 * checks are red by this rule, so every conclusion the Gate calls red has to be one this path
 * sends a Run at, or the pull request waits forever on a review that will not happen.
 */
const FAILED_CONCLUSIONS: readonly string[] = [
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
];

/**
 * The status-context states that are not red: passing, or not finished. Anything else — `ERROR`
 * as well as `FAILURE` — is a failure, which is how `claude-review.yml` buckets a context too. A
 * context is read by exclusion because its vocabulary belongs to whatever posted it, so the only
 * states worth naming are the few that mean "no complaint".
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
 * reports `state` instead. `conclusion` is read first because it is the field only a CheckRun has,
 * and an unfinished CheckRun carries it as `""` or null rather than as a verdict, which correctly
 * counts as not red.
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

/**
 * One `gh pr list --json ...` row.
 *
 * `gh`'s JSON is an external boundary like any other, so it crosses a schema: a field GitHub
 * renames fails here, naming itself, rather than becoming an `undefined` that reads as "nothing
 * is broken". Loose objects, because GitHub adds fields and a strict parse would break on a
 * field this code does not read.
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

/** One `gh pr list` row, reduced to an {@link OpenPullRequest}. */
export function toPullRequest(row: PullRequestRow): OpenPullRequest {
  const verdict = latestGateVerdict(
    (row.reviews ?? []).map((review) => ({
      author: review.author ? { login: review.author.login } : null,
      state: review.state,
      submittedAt: review.submittedAt,
    })),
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
    // Red by `isFailedCheck`, which covers both shapes an entry comes in. The Gate's own check is
    // red the same way as any other, so the name is what tells it apart, in `codeChecks`.
    failedChecks: (row.statusCheckRollup ?? [])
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

/**
 * The pull requests to consider, lowest number first, as foreman's `chooseFixes` takes them. One
 * is acted on per run, so the order decides which, and oldest-first means a pull request cannot
 * be starved by newer ones breaking.
 */
export function orderCandidates(pulls: OpenPullRequest[]): OpenPullRequest[] {
  return [...pulls]
    .filter((pullRequest) => pullRequest.issue !== null)
    .sort((a, b) => a.number - b.number);
}

/** An unparseable date is treated as the epoch, which is older than anything and so acts. */
function toMs(value: string): number {
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function verdictMs(pullRequest: OpenPullRequest): number {
  return pullRequest.gateVerdictAt === null
    ? 0
    : toMs(pullRequest.gateVerdictAt);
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
