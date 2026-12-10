import {
  DEFAULT_COMPLEXITY,
  READY_FOR_MINUTES,
  type Complexity,
} from "./config";
import { STATUS, complexityOf, isEligible, type Status } from "./labels";

/** One open issue, as `Ticket` in foreman's `src/gh.ts` holds it. */
export type Ticket = {
  number: number;
  title: string;
  repo: string;
  labels: string[];
  /** Open issues that must close before this one may start. Closed blockers are dropped. */
  blockedBy: number[];
};

/** One entry of an issue's timeline, narrowed to what the age rule reads. */
export type LabelEvent = {
  event: string;
  label: { name: string } | null;
  createdAt: Date;
};

/** `ageMinutes` in foreman's `src/state.ts`. */
export function ageMinutes(then: Date, now: Date): number {
  return (now.getTime() - then.getTime()) / 60_000;
}

/**
 * When the Ticket last became `status:ready`, read from its label events.
 *
 * The latest `labeled` event wins, so a Ticket that failed, went back to `status:ready` and is
 * waiting again is timed from the retry rather than from the first time it was ever queued.
 *
 * `null` means the events say nothing, and the caller must treat that as "not yet eligible"
 * rather than guessing from `createdAt`: an issue opened last week can have been labelled a
 * minute ago, and guessing in that direction is exactly the race with the laptop this delay
 * exists to avoid.
 */
export function readySince(
  events: LabelEvent[],
  label: string = STATUS.ready,
): Date | null {
  const labelled = events.filter(
    (event) => event.event === "labeled" && event.label?.name === label,
  );
  if (labelled.length === 0) return null;
  return labelled.reduce((latest, event) =>
    event.createdAt.getTime() > latest.createdAt.getTime() ? event : latest,
  ).createdAt;
}

/**
 * The backup rule: has this Ticket carried `status:ready` long enough that the laptop was
 * plainly not going to claim it? When the laptop is on it claims within about five minutes, so
 * this normally answers false and the cloud finds nothing to do.
 */
export function readyLongEnough(
  since: Date | null,
  now: Date,
  minutes: number = READY_FOR_MINUTES,
): boolean {
  if (since === null) return false;
  return ageMinutes(since, now) >= minutes;
}

/** `blockersOpen` in foreman's `src/decide.ts`. */
export function blockersOpen(ticket: Ticket): boolean {
  return ticket.blockedBy.length > 0;
}

const ORDER: Record<Complexity, number> = { high: 0, standard: 1, low: 2 };

/**
 * The Tickets the cloud may build, hardest first and lowest issue number breaking ties, exactly
 * as `chooseTickets` in foreman's `src/decide.ts` orders them.
 *
 * Unlike foreman's, this returns every candidate rather than slicing to a number of free slots.
 * The cloud has exactly one slot — the workflow's concurrency group is what enforces that — and
 * which candidate it takes depends on a per-Ticket question (`readyLongEnough`) that costs an
 * API call, so the caller walks this list in order and stops at the first Ticket old enough.
 * Walking the ordered list gives the same answer as ordering the fully filtered set.
 */
export function chooseTickets(
  tickets: Ticket[],
  defaultComplexity: Complexity = DEFAULT_COMPLEXITY,
): Ticket[] {
  return tickets
    .filter((ticket) => isEligible(ticket.labels) && !blockersOpen(ticket))
    .sort((a, b) => {
      const byComplexity =
        ORDER[complexityOf(a.labels, defaultComplexity)] -
        ORDER[complexityOf(b.labels, defaultComplexity)];
      return byComplexity !== 0 ? byComplexity : a.number - b.number;
    });
}

/** The model a Ticket's complexity asks for, as `launchRun` in foreman's `src/launch.ts` picks it. */
export function modelFor(
  labels: string[],
  models: Record<Complexity, string>,
  defaultComplexity: Complexity = DEFAULT_COMPLEXITY,
): { complexity: Complexity; model: string } {
  const complexity = complexityOf(labels, defaultComplexity);
  return { complexity, model: models[complexity] };
}

export type ClaimVerdict = { held: true } | { held: false; why: string };

/**
 * Whether the claim the cloud just made is really the cloud's.
 *
 * Labels are not a compare-and-swap. Between the eligibility check and the claim, the laptop
 * can have claimed the same Ticket, and nothing GitHub offers would have refused the second
 * write. Re-reading afterwards narrows that window to the round trip rather than closing it:
 * two hosts that both wrote `status:running` both read it back and both believe they hold it.
 * The branch check is the second, independent signal — the laptop's Run creates and pushes
 * `ticket/<N>` early — and together they make the surviving race a short one.
 *
 * What counts as "has started a branch" is a push newer than the `status:ready` label this Run
 * timed the Ticket from, and not a clock window. Every push an attempt made happened before the
 * settle that put the Ticket back to `status:ready`, so a branch older than that label event is
 * the debris of an attempt already accounted for; a fixed window would instead let a failed
 * attempt's own branch refuse the retry, and the Ticket would sit at `status:running` with
 * nothing running. A push newer than it is work somebody has started since, which is the case
 * this check exists for.
 */
export function claimVerdict(claim: {
  labels: string[];
  branchTip: Date | null;
  /** When the Ticket most recently became `status:ready`, from `readySince`. */
  readySince: Date;
}): ClaimVerdict {
  if (!claim.labels.includes(STATUS.running)) {
    return {
      held: false,
      why: `the Ticket is no longer ${STATUS.running}; something else moved it`,
    };
  }
  if (
    claim.branchTip !== null &&
    claim.branchTip.getTime() > claim.readySince.getTime()
  ) {
    return {
      held: false,
      why: `a ticket branch was pushed at ${claim.branchTip.toISOString()}, after this Ticket became ${STATUS.ready}, so another host has started it`,
    };
  }
  return { held: true };
}

/**
 * `pickFreshPullRequest` in foreman's `src/gh.ts`: an open pull request on the branch, touched
 * since this Run began.
 *
 * Both halves matter. A Ticket that has been attempted before often has a closed pull request on
 * the same branch, and `--state all` would read that as a success; an *open* one from an earlier
 * attempt is the same trap one layer down, which the freshness comparison catches. Comparing
 * `updatedAt` rather than `createdAt` keeps the real case where a Run pushes to a pull request
 * that already existed.
 */
export function pickFreshPullRequest(
  rows: { number: number; updatedAt: Date }[],
  since?: Date,
): number | null {
  const fresh =
    since === undefined
      ? rows
      : rows.filter((row) => row.updatedAt.getTime() >= since.getTime());
  // Highest number is the most recently opened.
  return fresh.sort((a, b) => b.number - a.number)[0]?.number ?? null;
}

export type Outcome = "review" | "retry" | "needs-human";

/** `outcomeOf` in foreman's `src/decide.ts`, including that attempts are counted from GitHub. */
export function outcomeOf(
  pullRequest: number | null,
  priorFailures: number,
  maxAttempts: number,
): Outcome {
  if (pullRequest !== null) return "review";
  return priorFailures + 1 >= maxAttempts ? "needs-human" : "retry";
}

/** The label `settle` writes for an outcome, as foreman's `settle` writes it. */
export function statusForOutcome(outcome: Outcome): Status {
  if (outcome === "review") return STATUS.review;
  return outcome === "retry" ? STATUS.ready : STATUS.needsHuman;
}

/**
 * What the failure comment says happened, from the job's own status. A job the runner cancelled
 * or that hit `timeout-minutes` is the cloud's equivalent of foreman reaping a Run that outlived
 * `runTimeoutMinutes`, and it reads differently from a Run that simply stopped short.
 */
export function whyFailed(jobStatus: string, timeoutMinutes: number): string {
  return jobStatus === "cancelled"
    ? `was cancelled or ran past its ${timeoutMinutes} minutes and was stopped`
    : "ended without opening a pull request";
}
