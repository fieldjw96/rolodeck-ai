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

/**
 * How recently a `ticket/<N>` branch must have moved to count as somebody else's work in
 * progress. The post-claim re-check stops the cloud building a Ticket the laptop has already
 * started a branch for; a branch nothing has touched for longer than a Run can live is instead
 * the debris of an attempt that died, and must not wedge the Ticket for ever. Longer than
 * `RUN_TIMEOUT_MINUTES`, so a laptop Run still inside its own timeout always counts.
 */
export const BRANCH_IN_USE_MINUTES = 60;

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
