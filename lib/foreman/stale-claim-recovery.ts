/**
 * Ticket #530: one pass over every open `status:running` Ticket, returning the laptop's dead
 * claims to `status:ready` so the cloud build backup can claim them.
 *
 * `./stale-claim.ts` decides; this orchestrates, the same split `pickAndClaim` and `settle` in
 * `./cloud-build.ts` use for the build backup, and for the same reason — the order calls happen
 * in, and that a Ticket can be left exactly as found, is the part worth testing against a fake
 * `Host` rather than the real queue.
 */

import { ALL_STATUSES, STATUS, type Status } from "./labels";
import { branchName } from "./prompt";
import {
  staleClaimCommentBody,
  staleClaimVerdict,
  type ClaimEvent,
  type CloudBuildActivity,
  type StaleClaimTicket,
} from "./stale-claim";

/** Everything this step does to the outside world, in one injectable shape. */
export type StaleClaimHost = {
  now(): Date;
  log(message: string): void;
  /** Every open issue currently labelled `status:running`. */
  listRunningTickets(): Promise<StaleClaimTicket[]>;
  /** The newest `labeled` event that put `status:running` on this issue, or `null` if none. */
  claimEvent(issue: number): Promise<ClaimEvent | null>;
  /** The newest comment on this issue, or `null` if it has none. */
  newestCommentAt(issue: number): Promise<Date | null>;
  /** When `branch` was last pushed, or `null` if the remote has no such branch. */
  branchTip(branch: string): Promise<Date | null>;
  /** Any open pull request has `branch` as its head. */
  openPullRequestOnBranch(branch: string): Promise<boolean>;
  /** Any open pull request closes this issue. */
  openPullRequestClosesTicket(issue: number): Promise<boolean>;
  cloudBuildActivity(ticketNumber: number): Promise<CloudBuildActivity>;
  /** The issue's labels, read fresh. Used for the re-read before writing, and nothing else. */
  labelsOf(issue: number): Promise<string[]>;
  setStatus(issue: number, add: Status, remove: Status[]): Promise<void>;
  comment(issue: number, body: string): Promise<void>;
};

export type RecoveryOutcome = {
  number: number;
  /** Whether this pass actually changed the Ticket's labels. Always `false` in `dryRun`. */
  acted: boolean;
  dryRun: boolean;
  reason: string;
};

/**
 * One pass. Every `status:running` Ticket is looked at and gets an entry in the result, stale or
 * not, so the caller can report on all of them — including in `dryRun`, where nothing is written.
 *
 * Nothing here is a lock. Labels are re-read immediately before writing for a Ticket this decides
 * is stale, and a Ticket whose labels changed since the decision — the laptop settling its own
 * dead Run, or (in principle) the cloud somehow claiming it — is left exactly as found: whichever
 * host made that change now owns the label, the same rule `pickAndClaim` applies to a lost race.
 */
export async function recoverStaleClaims(
  host: StaleClaimHost,
  options: { dryRun: boolean },
): Promise<RecoveryOutcome[]> {
  const tickets = await host.listRunningTickets();
  const now = host.now();
  const outcomes: RecoveryOutcome[] = [];

  for (const ticket of tickets) {
    const branch = branchName(ticket.number);
    const claim = await host.claimEvent(ticket.number);

    const verdict = staleClaimVerdict({
      ticket,
      claim,
      branchTipAt: await host.branchTip(branch),
      newestCommentAt: await host.newestCommentAt(ticket.number),
      openPullRequestOnBranch: await host.openPullRequestOnBranch(branch),
      openPullRequestClosesTicket: await host.openPullRequestClosesTicket(
        ticket.number,
      ),
      cloudBuildActivity: await host.cloudBuildActivity(ticket.number),
      now,
    });

    if (!verdict.stale) {
      host.log(`  #${ticket.number}: left alone (${verdict.reason})`);
      outcomes.push({
        number: ticket.number,
        acted: false,
        dryRun: options.dryRun,
        reason: verdict.reason,
      });
      continue;
    }

    if (options.dryRun) {
      host.log(
        `  #${ticket.number}: would return to ${STATUS.ready} (${verdict.reason})`,
      );
      outcomes.push({
        number: ticket.number,
        acted: false,
        dryRun: true,
        reason: verdict.reason,
      });
      continue;
    }

    const freshLabels = await host.labelsOf(ticket.number);
    if (!freshLabels.includes(STATUS.running)) {
      const reason = `labels changed since the decision (now ${freshLabels.join(", ") || "none"})`;
      host.log(`  #${ticket.number}: ${reason}; writing nothing`);
      outcomes.push({ number: ticket.number, acted: false, dryRun: false, reason });
      continue;
    }

    host.log(
      `  #${ticket.number}: returning to ${STATUS.ready} (${verdict.reason})`,
    );
    // The comment first, then the label: a reader who sees the Ticket already `status:ready`
    // with no explanation yet is a worse order than a comment that briefly outlives the label
    // change it describes having not happened yet.
    await host.comment(ticket.number, staleClaimCommentBody(verdict.claim));
    await host.setStatus(ticket.number, STATUS.ready, ALL_STATUSES);
    outcomes.push({
      number: ticket.number,
      acted: true,
      dryRun: false,
      reason: verdict.reason,
    });
  }

  return outcomes;
}
