/**
 * Ticket #530: whether a Ticket left at `status:running` is the laptop Foreman's claim, dead on
 * the vine.
 *
 * The laptop records no heartbeat anywhere on GitHub — its claim is the `status:running` label
 * arriving, nothing more — so the only signals available are who put that label on, how long ago,
 * and whether anything has happened since: a push to the Ticket's branch, a comment, an open pull
 * request, or a cloud build already under way. This file only decides, the same split
 * `lib/foreman/decide.ts` uses for the cloud build backup: the rule can return a Ticket a human is
 * mid-conversation on, so it is worth testing against fixed inputs rather than against the real
 * queue.
 */

import { STATUS } from "./labels";

/**
 * Above the laptop's `runTimeoutMinutes` of 45 (`RUN_TIMEOUT_MINUTES` in `./config`) plus settle
 * time: a Run the laptop is still legitimately running never reaches this age, and one that died
 * without pushing anything is indistinguishable from "about to push" for only a little while
 * longer than that.
 */
export const STALE_CLAIM_MINUTES = 60;

/**
 * Marks the comment this step posts when it returns a Ticket to `status:ready`. Deliberately not
 * `FAILURE_MARKER`: this is not a failed attempt by either host, and must not be counted as one by
 * `countFailedAttempts`.
 */
export const STALE_CLAIM_MARKER = "<!-- foreman:stale-claim -->";

/** The laptop Foreman's own `gh` login — Jack's — per CLAUDE.md and this Ticket's own Notes. */
export const LAPTOP_ACTOR = "fieldjw96";

/** When the newest `labeled` event that put `status:running` on a Ticket says it happened. */
export type ClaimEvent = { actor: string; at: Date };

/**
 * What a currently active (`in_progress` or `queued`) run of `Cloud Foreman - build` is known to
 * be doing, as far as its log can say.
 *
 * `"unknown"` covers both a queued run (nothing has claimed anything yet, so it could be about to
 * claim any Ticket) and an `in_progress` run whose log cannot be read or does not yet say what it
 * claimed — GitHub does not serve a running job's log reliably, so this is the common case while a
 * build is active, not the rare one.
 */
export type CloudBuildActivity = "building-this-ticket" | "clear" | "unknown";

export type StaleClaimTicket = { number: number; labels: string[] };

export type StaleClaimInput = {
  ticket: StaleClaimTicket;
  /** The newest `labeled` event that put `status:running` on this Ticket, or `null` if none. */
  claim: ClaimEvent | null;
  /** When `ticket/<n>` was last pushed, or `null` if it does not exist on the remote. */
  branchTipAt: Date | null;
  /** The newest comment on the Ticket, or `null` if it has none. */
  newestCommentAt: Date | null;
  /** Any open pull request has this Ticket's branch as its head. */
  openPullRequestOnBranch: boolean;
  /** Any open pull request closes this Ticket, by `closesIssue`'s closing keywords. */
  openPullRequestClosesTicket: boolean;
  cloudBuildActivity: CloudBuildActivity;
  now: Date;
};

export type StaleClaimVerdict =
  | { stale: true; claim: ClaimEvent; lastActivityAt: Date; reason: string }
  | { stale: false; reason: string };

function ageMinutes(then: Date, now: Date): number {
  return (now.getTime() - then.getTime()) / 60_000;
}

/**
 * Decides one Ticket. The checks are ordered cheapest and most definitive first: a Ticket that
 * fails any of them is left alone without the later facts mattering at all. `recoverStaleClaims`
 * still gathers every input before calling this — the ordering here is for clarity of the rule,
 * not an orchestration shortcut.
 */
export function staleClaimVerdict(input: StaleClaimInput): StaleClaimVerdict {
  const { ticket, claim, now } = input;

  if (!ticket.labels.includes(STATUS.running)) {
    return { stale: false, reason: `not ${STATUS.running}` };
  }

  for (const blocking of [STATUS.needsHuman, STATUS.review, STATUS.draft]) {
    if (ticket.labels.includes(blocking)) {
      return { stale: false, reason: `also carries ${blocking}` };
    }
  }

  if (claim === null) {
    return {
      stale: false,
      reason: `no labeled ${STATUS.running} event to read a claim from`,
    };
  }

  if (claim.actor !== LAPTOP_ACTOR) {
    return {
      stale: false,
      reason: `claimed by ${claim.actor}, not the laptop`,
    };
  }

  if (input.openPullRequestOnBranch) {
    return {
      stale: false,
      reason: "an open pull request has this Ticket's branch as its head",
    };
  }

  if (input.openPullRequestClosesTicket) {
    return { stale: false, reason: "an open pull request closes this Ticket" };
  }

  if (input.cloudBuildActivity === "building-this-ticket") {
    return {
      stale: false,
      reason: "a Cloud Foreman - build run is building this Ticket right now",
    };
  }

  if (input.cloudBuildActivity === "unknown") {
    return {
      stale: false,
      reason:
        "a Cloud Foreman - build run is active and which Ticket it is building could not be confirmed",
    };
  }

  // The claim event itself is always in the running; a push or a comment only extends the clock
  // when it happened after the claim, so debris from an earlier, already-accounted-for attempt
  // cannot keep a Ticket from ever going stale.
  let lastActivityAt = claim.at;
  if (
    input.branchTipAt !== null &&
    input.branchTipAt.getTime() > lastActivityAt.getTime()
  ) {
    lastActivityAt = input.branchTipAt;
  }
  if (
    input.newestCommentAt !== null &&
    input.newestCommentAt.getTime() > lastActivityAt.getTime()
  ) {
    lastActivityAt = input.newestCommentAt;
  }

  const age = ageMinutes(lastActivityAt, now);
  if (age < STALE_CLAIM_MINUTES) {
    return {
      stale: false,
      reason: `last activity was ${age.toFixed(1)} minute(s) ago, under the ${STALE_CLAIM_MINUTES}-minute threshold`,
    };
  }

  return {
    stale: true,
    claim,
    lastActivityAt,
    reason:
      `claimed by the laptop at ${claim.at.toISOString()}, with no open pull request and no ` +
      `branch push or comment newer than the claim in the last ${age.toFixed(1)} minute(s)`,
  };
}

const PACIFIC_TIME_ZONE = "America/Los_Angeles";

/** "12:15pm", matching the hand-written comments on #527 and #528 that this step's replaces. */
function pacificClock(date: Date): string {
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_TIME_ZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);
  return formatted.replace(" ", "").toLowerCase();
}

/** "20:15", the clock half of an ISO timestamp. */
function utcClock(date: Date): string {
  return date.toISOString().slice(11, 16);
}

/**
 * The comment this step posts before returning a Ticket to `status:ready`. Carries
 * `STALE_CLAIM_MARKER` and never `FAILURE_MARKER`: this is not a failed attempt.
 */
export function staleClaimCommentBody(claim: ClaimEvent): string {
  return [
    STALE_CLAIM_MARKER,
    `The laptop Foreman claimed this Ticket at ${pacificClock(claim.at)} PT (${utcClock(claim.at)} UTC), ` +
      `and in the ${STALE_CLAIM_MINUTES} minutes since, no open pull request and no branch push or ` +
      `comment newer than the claim appeared. The cloud build only picks up \`${STATUS.ready}\` ` +
      `Tickets and never reclaims a stale \`${STATUS.running}\` one, so it would never be built. ` +
      `Returning it to \`${STATUS.ready}\` for the cloud build backup to claim.`,
  ].join("\n");
}
