/**
 * Ported from `fieldjw96/foreman`'s `src/rereview.ts` for the cloud backup workflow
 * (`.github/workflows/cloud-foreman-pr-maintenance.yml`). Pure and IO-free: the edge that
 * fetches and posts to GitHub lives in `scripts/cloud-foreman-pr-maintenance.ts`.
 *
 * One deliberate difference from the original: foreman's `needsStuckReport` takes
 * `hasLiveRun`, read from its own local state file of running processes. This cloud workflow
 * has no process to see — the whole point of the backup is that it coordinates with the
 * laptop Foreman only through GitHub labels, comments and PR state — so `hasLiveRun` here is
 * supplied by the caller from the Ticket issue's own `status:running` label, which is the
 * durable signal foreman's own `tick.ts` sets before launching a Run and clears once the Run
 * settles. See `scripts/cloud-foreman-pr-maintenance.ts`'s `ticketIsRunning`.
 */

import { type OpenPullRequest } from "./pulls";

/** The exact body the review workflow matches on. It tests the comment *starts* with this. */
export const REVIEW_COMMAND = "/review";

/**
 * Posting this comment with this workflow's own `GITHUB_TOKEN` starts no review at all:
 * GitHub raises no new `issue_comment` run from an event a workflow's job token created, so
 * `github-actions[bot]` posting `/review` is a comment and nothing more (`docs/review-gate.md`,
 * Ticket #516). That is unchanged here, deliberately: this backup is scoped to the same
 * `GITHUB_TOKEN`-only, no-new-secrets constraint as the rest of it, and the comment still does
 * its other job of recording, on the pull request itself, that a fresh review was asked for and
 * when — the same durable signal `needsReviewRequest` reads back via `lastReviewRequestAt`. The
 * gap this leaves — nothing has actually dispatched a review — is what
 * `.github/workflows/review-catch-up.yml` closes, on its own schedule, independent of whether
 * any `/review` comment here ever took effect.
 */

/**
 * Whether this workflow should ask for a fresh review on a pull request it is otherwise
 * waiting on. Ported verbatim from foreman's `needsReviewRequest`.
 */
export function needsReviewRequest(
  pr: OpenPullRequest,
  lastRequestAt: string | null,
): boolean {
  const asked = lastRequestAt === null ? 0 : new Date(lastRequestAt).getTime();

  // The Gate's own check failed, meaning the reviewer did not finish rather than that it
  // objected. Keyed on when that failure concluded rather than on the commit, because a review
  // can fail without the branch moving at all.
  if (pr.gateCheckFailedAt !== null) {
    return asked < new Date(pr.gateCheckFailedAt).getTime();
  }

  if (pr.gateVerdictAt === null) return false;

  const committedAt = new Date(pr.lastCommitAt).getTime();
  const verdictAt = new Date(pr.gateVerdictAt).getTime();

  // No Gate check on the current head at all: updating a branch makes a new head and nothing
  // re-runs the Gate for it, so the check stays on the commit it was posted for while the
  // verdict still reads as newer than the commit.
  if (!pr.gateCheckOnHead) {
    return lastRequestAt === null || committedAt > asked;
  }

  if (committedAt <= verdictAt) return false;

  if (lastRequestAt === null) return true;
  return committedAt > asked;
}

export type PullComment = { body: string; createdAt: string };

/**
 * When someone last asked for a review on this pull request. Matches the same way the review
 * workflow does, on the comment *starting* with the command, so a comment that merely mentions
 * it in prose is correctly not counted as having asked. Deliberately not restricted to this
 * workflow's own comments: a fix Run or the laptop Foreman that asked for itself has asked.
 */
export function lastReviewRequestAt(comments: PullComment[]): string | null {
  const requests = comments.filter((c) => c.body.startsWith(REVIEW_COMMAND));
  return requests[requests.length - 1]?.createdAt ?? null;
}

/** Marks a comment as this workflow (or the laptop Foreman) saying a PR has stopped moving. */
export const STUCK_MARKER = "<!-- foreman:stuck -->";

/** When a stuck report was last posted on this pull request, if one has been. */
export function lastStuckReportAt(comments: PullComment[]): string | null {
  const reports = comments.filter((c) => c.body.includes(STUCK_MARKER));
  return reports[reports.length - 1]?.createdAt ?? null;
}

/**
 * How long a waiting pull request may go without anything happening before it is reported.
 * Ported verbatim from foreman: the longest legitimate wait is a review behind a full CI run,
 * under an hour end to end, and three hours is comfortably past that.
 */
export const STUCK_AFTER_MS = 3 * 60 * 60 * 1000;

/**
 * Whether this workflow should say out loud that a pull request has stopped moving. Ported
 * verbatim from foreman's `needsStuckReport`, aside from `hasLiveRun`'s source — see this
 * file's header comment.
 */
export function needsStuckReport(
  pr: OpenPullRequest,
  lastRequestAt: string | null,
  lastReportAt: string | null,
  hasLiveRun: boolean,
  now: Date,
): boolean {
  // A Run working on this pull request right now is exactly the thing that will move it, and
  // it may legitimately take most of an hour before it pushes anything.
  if (hasLiveRun) return false;

  const quietSince = quietSinceMs(pr, lastRequestAt);
  if (now.getTime() - quietSince < STUCK_AFTER_MS) return false;

  // Said once per stall, not once per tick. A report older than the last thing that happened
  // belongs to a previous stall, and this one has not been reported yet.
  if (lastReportAt === null) return true;
  return new Date(lastReportAt).getTime() < quietSince;
}

/** The newest moment anything happened to this pull request. */
function quietSinceMs(
  pr: OpenPullRequest,
  lastRequestAt: string | null,
): number {
  return Math.max(
    ...[pr.lastCommitAt, pr.gateVerdictAt, lastRequestAt]
      .filter((at): at is string => at !== null)
      .map((at) => new Date(at).getTime()),
  );
}

/**
 * What this workflow says about a stalled pull request: what it can see, and since when. No
 * instruction and no diagnosis, because it does not know which of the two cases this is.
 */
export function stuckReport(
  pr: OpenPullRequest,
  lastRequestAt: string | null,
): string {
  const since = new Date(quietSinceMs(pr, lastRequestAt)).toISOString();
  const checks =
    pr.failedChecks.length === 0 ? "none red" : pr.failedChecks.join(", ");
  return [
    STUCK_MARKER,
    `Nothing has happened here since ${since}, and this pull request is not merging.`,
    "",
    `- Gate verdict: ${pr.gateVerdict ?? "none"}`,
    `- Gate check on the head commit: ${pr.gateCheckOnHead ? "yes" : "no"}`,
    `- Checks: ${checks}`,
    `- Mergeable: ${pr.mergeable}, state ${pr.mergeState}`,
    `- Auto-merge: ${pr.autoMergeArmed ? "armed" : "not armed"}`,
    "",
    "This is the cloud backup workflow reporting rather than diagnosing: waiting on a code",
    "owner and waiting on something that will never arrive look the same from here. If it is",
    "the former, this is just a nudge.",
  ].join("\n");
}

/**
 * Whether the branch merges cleanly but is out of date with its base. Ported verbatim from
 * foreman's `needsBranchUpdate`.
 */
export function needsBranchUpdate(mergeState: string): boolean {
  return mergeState.toUpperCase() === "BEHIND";
}

/**
 * Whether to tell GitHub to merge this pull request once its requirements are met. Ported
 * verbatim from foreman's `needsAutoMergeArming`. Arming is safe by construction: it never
 * bypasses a rule, since GitHub still merges only when every required check is green, the Gate
 * has approved, the branch is current, and any CODEOWNERS path has its human approval.
 */
export function needsAutoMergeArming(pr: {
  autoMergeArmed: boolean;
  issue: number | null;
}): boolean {
  return !pr.autoMergeArmed && pr.issue !== null;
}
