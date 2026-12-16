/**
 * Whether the tip of `main` is missing its Deploy run, and so needs one started.
 *
 * Ticket #515. A pull request that auto-merges is merged by `github-actions[bot]` with the job's
 * own `GITHUB_TOKEN`, and GitHub starts no workflow run from an event that token caused —
 * `workflow_dispatch` and `repository_dispatch` are the two exceptions. So `deploy.yml`'s push
 * trigger never fires for such a merge, and production quietly falls behind `main` with nothing
 * red anywhere: PR #513 merged at 2026-12-10T22:02:01Z and the newest Deploy run was the push
 * run from 21:40:26Z.
 *
 * Everything here is a pure function of a tip commit, the Deploy runs GitHub lists for that
 * commit, and a current time. `scripts/deploy-catch-up.ts` is what reaches GitHub and posts the
 * dispatch; this file only decides. That split is the point: the decision can start a production
 * deploy, so it is worth being able to test it offline against fixed inputs rather than reading
 * a shell step and hoping.
 */

/**
 * How old the tip of `main` must be before a missing Deploy run counts as a missing deploy.
 *
 * This absorbs the ordinary gap between a merge landing and its run appearing: a push-triggered
 * run is created within seconds, but it is queued, and GitHub's own API has been seen to answer
 * a filtered query before the run it filters for is visible. Ten minutes is far past that and
 * still well inside the cadence of the catch-up schedule, so a merge that genuinely started no
 * run is deployed within about 25 minutes while a merge that started one normally is never
 * touched.
 *
 * It also makes the double-deploy case rare rather than impossible. If a push run does appear
 * late, a dispatched run for the same commit queues behind it in `deploy.yml`'s `production`
 * concurrency group and redeploys the same commit, which is harmless.
 */
export const TIP_GRACE_MS = 10 * 60 * 1000;

/**
 * One run of `deploy.yml` as GitHub lists it, reduced to what the rule reads.
 *
 * `status` and `conclusion` are carried for the log line only. The rule deliberately ignores
 * both: a run that is queued, in progress, succeeded, failed or cancelled all count equally as
 * "this commit has a Deploy run". A tip whose deploy failed or was cancelled is therefore not
 * retried automatically, which is what `docs/deploying.md` already says — re-running a deploy is
 * a person's decision, because the reason it failed usually is too.
 */
export type DeployRun = {
  /** The commit the run was created for. */
  headSha: string;
  /** `queued`, `in_progress` or `completed`, as GitHub reports it. */
  status: string | null;
  /** `success`, `failure`, `cancelled`, … or null while the run is not yet complete. */
  conclusion: string | null;
  /** `push`, `workflow_dispatch`, … Read for the log; the rule counts every event. */
  event: string | null;
};

export type CatchUpInput = {
  /** The commit `main` points at now. */
  tipSha: string;
  /**
   * The tip's committer date, not its author date. A rebase or a squash-merge rewrites the
   * committer date to when the commit landed, which is the question being asked here; the author
   * date can be days older, and would make a freshly merged commit look long overdue.
   */
  tipCommittedAt: Date;
  /** The runs of `deploy.yml` GitHub lists for that commit. */
  runsForTip: readonly DeployRun[];
  now: Date;
};

export type CatchUpVerdict =
  /** No run of `deploy.yml` exists for the tip and the tip is past its grace: start one. */
  | "no-run-for-the-tip"
  /** The tip is too recently committed to conclude anything; look again next time. */
  | "tip-too-new"
  /** A run of `deploy.yml` already exists for the tip, whatever became of it. */
  | "already-has-a-run";

export type CatchUpDecision = {
  verdict: CatchUpVerdict;
  /** Whether to dispatch. The verdict says why. */
  dispatch: boolean;
  /** One line for the log saying what was decided and on what evidence. */
  reason: string;
  /** How old the tip was when this was decided. */
  tipAgeMs: number;
};

/** Minutes, to one decimal, for a log line a person reads rather than a machine. */
function minutes(ms: number): string {
  return `${(ms / 60_000).toFixed(1)}m`;
}

/** `success`, `queued`, `in_progress (push)` — whatever is known about a run, in one phrase. */
function describeRun(run: DeployRun): string {
  const state = run.conclusion ?? run.status ?? "unknown";
  return run.event === null ? state : `${state} (${run.event})`;
}

/**
 * Should a Deploy run be started for the tip of `main`.
 *
 * Dispatch if and only if both hold:
 *
 *   a. the tip commit is more than `TIP_GRACE_MS` old by its committer date, and
 *   b. no run of `deploy.yml` is listed for that commit, of any event, status or conclusion.
 *
 * (b) is checked first, because "it already has a run" is the more specific fact and the more
 * useful log line; the two orders dispatch identically, since either one on its own refuses.
 *
 * A run GitHub lists whose `head_sha` is not the tip is not counted. The query that produced the
 * list is already filtered by `head_sha`, so that should never happen — but a filter trusted
 * without checking is exactly how this would come to dispatch on the strength of some other
 * commit's run, and the cost of being wrong here is a deploy that does not happen.
 */
export function decideCatchUp(input: CatchUpInput): CatchUpDecision {
  const { tipSha, tipCommittedAt, runsForTip, now } = input;

  const tipAgeMs = now.getTime() - tipCommittedAt.getTime();
  const wanted = tipSha.toLowerCase();
  const matching = runsForTip.filter(
    (run) => run.headSha.toLowerCase() === wanted,
  );
  const ignored = runsForTip.length - matching.length;
  const ignoredNote =
    ignored === 0
      ? ""
      : ` ${ignored} listed run(s) for another commit were ignored.`;

  if (matching.length > 0) {
    return {
      verdict: "already-has-a-run",
      dispatch: false,
      reason:
        `${tipSha} already has ${matching.length} Deploy run(s) — ` +
        `${matching.map(describeRun).join(", ")}. Nothing to start.` +
        ignoredNote,
      tipAgeMs,
    };
  }

  // Strictly greater: a tip exactly at the grace is still inside it. The boundary has to fall
  // one way or the other and the conservative way is the one that does not deploy.
  if (tipAgeMs <= TIP_GRACE_MS) {
    return {
      verdict: "tip-too-new",
      dispatch: false,
      reason:
        `${tipSha} has no Deploy run, but it was committed ${minutes(tipAgeMs)} ago, ` +
        `inside the ${minutes(TIP_GRACE_MS)} grace a push-triggered run is given to appear.` +
        ignoredNote,
      tipAgeMs,
    };
  }

  return {
    verdict: "no-run-for-the-tip",
    dispatch: true,
    reason:
      `${tipSha} was committed ${minutes(tipAgeMs)} ago and has no Deploy run of any kind, ` +
      `so its merge started none. Dispatching Deploy against main.` +
      ignoredNote,
    tipAgeMs,
  };
}
