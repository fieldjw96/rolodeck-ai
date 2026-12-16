/**
 * Ticket #516: which open pull requests are missing a review Gate run, and therefore need one
 * started by hand.
 *
 * The Gate (`.github/workflows/claude-review.yml`) leaves a `review` check on a pull request's
 * head commit, and the branch ruleset ADR 0012 describes will not merge without it. Two things
 * can leave a head commit with no such check: a `pull_request` run that fired for an earlier
 * head (`synchronize` is deliberately absent from that workflow, so a push leaves the old
 * verdict behind on an older commit), and a `/review` comment posted by a workflow using
 * `GITHUB_TOKEN`, which starts no `issue_comment` run at all. Pull requests #512, #509, #506 and
 * #507 all sat green, approved and unmergeable for exactly that reason.
 *
 * Everything here is a pure function of facts already fetched: GitHub's API and the dispatch
 * live in `scripts/review-catch-up.ts`, the same split `lib/ingest/freshness.ts` has with
 * `scripts/check-ingest-freshness.ts`. The rule being testable offline is the point — a
 * catch-up that dispatches too eagerly spends a review on every pull request every 15 minutes,
 * which is the cost `synchronize` was removed to avoid.
 */

/**
 * How settled a head commit must be before a review is dispatched for it.
 *
 * The Gate's own `pull_request` trigger fires on `opened`, `reopened` and `ready_for_review`,
 * and that run takes a few seconds to register its check. A brand-new pull request therefore
 * looks exactly like one whose review never ran, and dispatching for it would double-review it.
 * Ten minutes is comfortably past "the run is queued and the check has not appeared yet" while
 * still well inside one catch-up interval, so a genuinely missing review waits at most two
 * passes.
 */
export const HEAD_SETTLE_MS = 10 * 60 * 1000;

/**
 * At most three reviews started per run.
 *
 * A review is not free — it is a Claude run against a whole diff — and this workflow fires every
 * 15 minutes. The cap is what keeps a bad day (say, the rule going wrong, or ten stuck pull
 * requests at once) to a bounded cost rather than one review per open pull request per quarter
 * hour. Oldest head first, so the pull request that has been stuck longest is served first and
 * the queue drains in order rather than starving.
 */
export const MAX_DISPATCHES_PER_RUN = 3;

/** Only pull requests into `main` are gated, so only those are caught up. */
export const BASE_BRANCH = "main";

/** The check run the Gate posts on the head commit, and the one the ruleset requires. */
export const REVIEW_CHECK_NAME = "review";

/** The workflow dispatched, by file name, as GitHub's dispatch route takes it. */
export const REVIEW_WORKFLOW_FILE = "claude-review.yml";

/** `name:` in `claude-review.yml`, which is how its runs are found among a repository's. */
export const REVIEW_WORKFLOW_NAME = "Claude Review";

/** One open pull request, with everything the rule needs to decide about it. */
export type CatchUpPullRequest = {
  number: number;
  draft: boolean;
  /** The branch it merges into, `base.ref` from GitHub's API. */
  baseRef: string;
  headSha: string;
  /** The head commit's committer date — when the commit landed, not when it was authored. */
  headCommittedAt: Date;
  /** Every check run on the head SHA, by name, of any status or conclusion. */
  checkRunNames: readonly string[];
};

export type CatchUpInput = {
  pullRequests: readonly CatchUpPullRequest[];
  /**
   * The titles of every queued or in-progress `Claude Review` run. A review already on its way
   * for a pull request is why `claude-review.yml` carries a `run-name` ending in `#<number>`:
   * without it, a dispatch that has not yet posted its check is indistinguishable from no
   * dispatch at all, and every catch-up pass would start another one.
   */
  activeReviewRunTitles: readonly string[];
  now: Date;
};

/** Why one pull request was or was not dispatched for. One per pull request, for the log. */
export type CatchUpReason =
  | "no-review-check"
  | "draft"
  | "other-base"
  | "head-too-new"
  | "review-check-present"
  | "review-already-running"
  | "over-the-cap";

export type CatchUpDecision = {
  pullRequest: number;
  dispatch: boolean;
  reason: CatchUpReason;
};

export type CatchUpPlan = {
  /** Every pull request considered, oldest head first, whether dispatched for or not. */
  decisions: CatchUpDecision[];
  /** The pull request numbers to dispatch a review for, in the order they were chosen. */
  dispatch: number[];
};

/**
 * Whether this check looks at a pull request at all, from the pull-request listing alone.
 *
 * Separate from `chooseCatchUpDispatches` so the edge can skip fetching a commit and its check
 * runs for a pull request that was never a candidate. The full rule re-checks both facts, so
 * this is an optimisation and never the only place a draft is excluded.
 */
export function isCatchUpCandidate(pullRequest: {
  draft: boolean;
  baseRef: string;
}): boolean {
  return !pullRequest.draft && pullRequest.baseRef === BASE_BRANCH;
}

/**
 * Whether a workflow run's title is the review for pull request `number`.
 *
 * `#` anchors the match, which is what keeps `#51` from matching a run for `#512`: the suffix
 * compared includes the hash, so a longer number cannot end with a shorter one's suffix.
 */
export function titleTargetsPullRequest(
  title: string,
  number: number,
): boolean {
  return title.trimEnd().endsWith(`#${number}`);
}

/**
 * The pull requests to start a review for, and why each one was or was not chosen.
 *
 * A dispatch happens if and only if all three hold: the head commit has settled
 * (`HEAD_SETTLE_MS`), no check run named `review` exists on that head SHA whatever its status or
 * conclusion, and no queued or in-progress `Claude Review` run is already pointed at this pull
 * request. Any one of them failing is a skip with its own reason, so the log says which.
 */
export function chooseCatchUpDispatches(input: CatchUpInput): CatchUpPlan {
  const ordered = [...input.pullRequests].sort(
    (a, b) => a.headCommittedAt.getTime() - b.headCommittedAt.getTime(),
  );

  const decisions: CatchUpDecision[] = [];
  const dispatch: number[] = [];

  for (const pullRequest of ordered) {
    const reason = skipReason(pullRequest, input);

    if (reason !== null) {
      decisions.push({
        pullRequest: pullRequest.number,
        dispatch: false,
        reason,
      });
      continue;
    }

    if (dispatch.length >= MAX_DISPATCHES_PER_RUN) {
      decisions.push({
        pullRequest: pullRequest.number,
        dispatch: false,
        reason: "over-the-cap",
      });
      continue;
    }

    decisions.push({
      pullRequest: pullRequest.number,
      dispatch: true,
      reason: "no-review-check",
    });
    dispatch.push(pullRequest.number);
  }

  return { decisions, dispatch };
}

/** The first reason this pull request is not dispatched for, or `null` if there is none. */
function skipReason(
  pullRequest: CatchUpPullRequest,
  input: CatchUpInput,
): CatchUpReason | null {
  if (pullRequest.draft) {
    return "draft";
  }

  if (pullRequest.baseRef !== BASE_BRANCH) {
    return "other-base";
  }

  const headAgeMs = input.now.getTime() - pullRequest.headCommittedAt.getTime();

  if (headAgeMs <= HEAD_SETTLE_MS) {
    return "head-too-new";
  }

  if (pullRequest.checkRunNames.includes(REVIEW_CHECK_NAME)) {
    return "review-check-present";
  }

  const running = input.activeReviewRunTitles.some((title) =>
    titleTargetsPullRequest(title, pullRequest.number),
  );

  if (running) {
    return "review-already-running";
  }

  return null;
}

/** One line per decision, for the run log. */
export function describeDecision(decision: CatchUpDecision): string {
  const explanation: Record<CatchUpReason, string> = {
    "no-review-check":
      "its head commit has no review check and no review is running; dispatching one",
    draft: "it is a draft",
    "other-base": `it does not merge into ${BASE_BRANCH}`,
    "head-too-new": `its head commit is less than ${HEAD_SETTLE_MS / 60_000} minutes old`,
    "review-check-present": `its head commit already carries a "${REVIEW_CHECK_NAME}" check`,
    "review-already-running": `a ${REVIEW_WORKFLOW_NAME} run for it is queued or in progress`,
    "over-the-cap": `this run has already dispatched ${MAX_DISPATCHES_PER_RUN} review(s)`,
  };

  return `#${decision.pullRequest}: ${explanation[decision.reason]}`;
}
