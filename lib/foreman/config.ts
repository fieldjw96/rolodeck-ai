/**
 * The laptop Foreman's own numbers, mirrored for the cloud backup build.
 *
 * Ticket #496. The laptop supervisor (`fieldjw96/foreman`) keeps running unchanged; the cloud
 * workflow is a backup that turns a Ticket into a pull request when the laptop has not claimed
 * it, for example because the laptop is off. The two coordinate through GitHub labels and
 * comments and through nothing else, which is only safe while they agree on these constants.
 *
 * Mirrored rather than imported: this repo cannot depend on the supervisor's source, and a copy
 * that is wrong in a way nobody notices is the risk. So every value below names where it comes
 * from, and the tests next door pin the ones a drift would break silently.
 */

/** `complexity:*` on a Ticket, as `complexityOf` in foreman's `src/labels.ts` reads it. */
export type Complexity = "high" | "standard" | "low";

/** `defaultComplexity` in `fieldjw96/foreman/foreman.config.json`. */
export const DEFAULT_COMPLEXITY: Complexity = "standard";

/** `models` in `fieldjw96/foreman/foreman.config.json`. */
export const MODELS: Record<Complexity, string> = {
  high: "claude-opus-5",
  standard: "claude-sonnet-5",
  low: "claude-haiku-4-5-20251001",
};

/** `maxAttempts` in `foreman.config.json`, read by `outcomeOf` in foreman's `src/decide.ts`. */
export const MAX_ATTEMPTS = 2;

/** `runTimeoutMinutes` in `foreman.config.json`: how long the laptop lets one Run live. */
export const RUN_TIMEOUT_MINUTES = 45;

/**
 * The cloud job's own wall. Longer than `RUN_TIMEOUT_MINUTES` so the build is bounded by the
 * same 45 minutes the laptop gives a Run, with room for the checkout, `npm ci` and settling
 * either side of it. Asserted against the workflow's `timeout-minutes`.
 */
export const JOB_TIMEOUT_MINUTES = 50;

/**
 * The backup rule. A Ticket is the laptop's to claim first, and the laptop claims within about
 * five minutes of a tick seeing it, so the cloud waits four times that before treating a
 * `status:ready` Ticket as unclaimed. Measured from the `labeled` event that put `status:ready`
 * on it, never from `updated_at`: a comment or an edit bumps `updated_at` and would hide an
 * hour-old Ticket from this check for another twenty minutes.
 */
export const READY_FOR_MINUTES = 20;

/** `FAILURE_MARKER` in foreman's `src/tick.ts`. Both hosts count these comments. */
export const FAILURE_MARKER = "<!-- foreman:run-failed -->";

/**
 * `ALLOWED_TOOLS` in foreman's `src/launch.ts`, minus `PowerShell`: the runner is Linux, where
 * that tool does not exist. `Bash` is the one that matters — the Run commits, pushes and opens
 * its own pull request with it.
 */
export const ALLOWED_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "WebFetch",
  "TodoWrite",
  "Task",
  "Bash",
].join(",");

/**
 * `GATE_CHECK` in foreman's `src/pulls.ts`: the check the review Gate posts for itself, and the
 * job id of `.github/workflows/claude-review.yml`'s one job, which is what makes it the name on
 * the check run.
 *
 * It is the one red check that says nothing about the code under it. The Gate goes red when the
 * reviewer failed to finish — exhausting its turn budget on a large diff is how that actually
 * happens — and the remedy is another review rather than a Run sent at code nobody has faulted.
 */
export const GATE_CHECK = "review";

/**
 * `FIX_MARKER` in foreman's `src/tick.ts`. Both hosts count these comments, which is the only
 * reason one attempt cap can cover two hosts that share no state: a comment the laptop wrote is
 * a comment the cloud can see, and the reverse.
 */
export const FIX_MARKER = "<!-- foreman:fix-run -->";

/**
 * `maxFixAttempts` in `fieldjw96/foreman/foreman.config.json`, which omits the key and so takes
 * the 3 that `src/config.ts` defaults it to. Counted from {@link FIX_MARKER} comments, so the
 * fourth attempt on a pull request asks for a human whichever host made the first three.
 */
export const MAX_FIX_ATTEMPTS = 3;

/**
 * The logins a review by the Gate can carry. `gateReviewer` in foreman's `src/config.ts` is
 * `"github-actions"`, and that is the bug the Gate caught on PR #507 and this Ticket folds in:
 * `claude-review.yml` posts its reviews with `GITHUB_TOKEN`, and GitHub attributes those to
 * `github-actions[bot]`. Matching only the bare name found no verdict at all, so a rejected
 * pull request looked to the cloud like one nobody had reviewed, and was never fixed.
 *
 * Both spellings are accepted rather than only the real one: the laptop's own copy still reads
 * the bare name, and a reviewer identity the two hosts disagree about is worse than one that is
 * generous at the edges.
 */
export const GATE_REVIEWERS: readonly string[] = [
  "github-actions[bot]",
  "github-actions",
];

/** Whether a review's author is the Gate. See {@link GATE_REVIEWERS}. */
export function isGateReviewer(login: string | null | undefined): boolean {
  return login != null && GATE_REVIEWERS.includes(login);
}

/**
 * Authors of the Gate's *inline* findings on a pull request.
 *
 * Distinct from {@link GATE_REVIEWERS}: the verdict review is posted with `GITHUB_TOKEN` as
 * `github-actions[bot]`, but the line comments are posted by the Claude GitHub App
 * (`claude[bot]`) through `claude-review.yml`'s inline-comment tool, and only then is the
 * verdict submitted. Matching only {@link GATE_REVIEWERS} would leave a fix Run with the
 * headline and none of the notes attached to particular lines.
 *
 * Both `claude` and `claude[bot]` are accepted the same way {@link GATE_REVIEWERS} accepts
 * both spellings of the Actions bot: GraphQL shortens the login, the REST review-comments
 * endpoint does not.
 */
export const GATE_FINDING_AUTHORS: readonly string[] = [
  "claude[bot]",
  "claude",
  ...GATE_REVIEWERS,
];

/** Whether a review comment's author is a Gate finding. See {@link GATE_FINDING_AUTHORS}. */
export function isGateFindingAuthor(login: string | null | undefined): boolean {
  return login != null && GATE_FINDING_AUTHORS.includes(login);
}

/**
 * The backup rule for the fix path, the twin of {@link READY_FOR_MINUTES}.
 *
 * An awake laptop ticks every minute and claims a broken pull request almost at once. Twenty
 * minutes of a red check, a rejection or a conflict with nothing claiming the Ticket means
 * nothing is going to, and the cloud takes it. Measured from the newest of the three things
 * that can say a pull request is broken, so a fresh complaint restarts the wait rather than
 * inheriting an older one's clock.
 */
export const NEEDS_FIX_FOR_MINUTES = 20;
