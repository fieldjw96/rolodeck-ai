/**
 * Ported from `fieldjw96/foreman`'s `src/pulls.ts` and `src/fix.ts` for the cloud backup
 * workflow (`.github/workflows/cloud-foreman-pr-maintenance.yml`). Pure and IO-free by design,
 * the same way the originals are: the edge that reads GitHub lives in
 * `scripts/cloud-foreman-pr-maintenance.ts`, and everything here is decided from values that
 * edge already fetched.
 *
 * `chooseFixes` and the Run-launching half of `fix.ts` are deliberately not ported: fixing PRs
 * is its own backup Ticket, out of scope here. `classifyPullRequest` is ported because this
 * workflow still needs to tell a `waiting` pull request from the other two states, to decide
 * whether to ask for a review or report one as stuck.
 */

/** The check the review Gate posts for itself: the `review` job in `claude-review.yml`. */
export const GATE_CHECK = "review";

/** The login `claude-review.yml` posts its verdicts as, confirmed on this repo's own PRs. */
export const GATE_LOGIN = "github-actions";

export type GateVerdict = "APPROVED" | "CHANGES_REQUESTED";

/**
 * An open pull request, reduced to the facts that decide what this workflow should do with it.
 * Mirrors foreman's own `OpenPullRequest`.
 */
export type OpenPullRequest = {
  repo: string;
  number: number;
  branch: string;
  issue: number | null;
  lastCommitAt: string;
  gateVerdict: GateVerdict | null;
  gateVerdictAt: string | null;
  failedChecks: string[];
  /** UNKNOWN means GitHub has not finished working it out, and must never be read as either answer. */
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** GitHub's finer-grained view; "BEHIND" is the one `needsBranchUpdate` acts on. */
  mergeState: string;
  autoMergeArmed: boolean;
  gateCheckFailedAt: string | null;
  gateCheckOnHead: boolean;
  /**
   * A parked, incomplete Run's pull request (`lib/foreman/prompt.ts`'s documented "push what
   * you have and open a draft pull request" case). Not ready for a review, for auto-merge, or
   * for a stuck report: it is expected to sit quietly until whoever is working it marks it
   * ready, the same way `review-catch-up.yml`'s own `isCatchUpCandidate` excludes a draft.
   */
  isDraft: boolean;
};

/** The issue a pull request closes, read from "Closes #N" in its body. */
export function closesIssue(body: string): number | null {
  const match = /\b(?:closes|fixes|resolves)\s+#(\d+)\b/i.exec(body);
  return match ? Number(match[1]) : null;
}

export type RawReview = {
  author: { login: string } | null;
  state: string;
  submittedAt: string;
};

/**
 * The Gate's own latest verdict. Only APPROVED and CHANGES_REQUESTED are verdicts, so a
 * COMMENTED review neither approves nor blocks, and only the latest one counts.
 */
export function latestGateVerdict(
  reviews: RawReview[],
  gateLogin: string,
): { state: GateVerdict; at: string } | null {
  const verdicts = reviews
    .filter((r) => r.author?.login === gateLogin)
    .filter(
      (r): r is RawReview & { state: GateVerdict } =>
        r.state === "APPROVED" || r.state === "CHANGES_REQUESTED",
    );
  const last = verdicts[verdicts.length - 1];
  if (last === undefined) return null;
  return { state: last.state, at: last.submittedAt };
}

export type PullRequestState = "needs-fix" | "waiting" | "ready-to-merge";

/**
 * Whether a pull request needs a Run sent back to it, is merely waiting on something, or is
 * ready to merge. Ported verbatim from foreman's `classifyPullRequest` in `src/fix.ts`; this
 * workflow only acts on `waiting` (asking for a review, or reporting a stall), but still needs
 * to tell it apart from the other two states the same way foreman's own tick does.
 */
export function classifyPullRequest(
  pr: OpenPullRequest,
  now: Date = new Date(),
): PullRequestState {
  const committedAt = new Date(pr.lastCommitAt).getTime();

  // A conflict outranks everything: a pull request that no longer merges cannot land however
  // green its checks are or however warmly the Gate approved it.
  if (pr.mergeable === "CONFLICTING") return "needs-fix";

  // A red check is always about the current head. The Gate's own check is excluded: it going
  // red means the reviewer failed to finish, not that it objected to the code.
  const codeChecks = pr.failedChecks.filter((name) => name !== GATE_CHECK);
  if (codeChecks.length > 0) return "needs-fix";
  if (pr.failedChecks.includes(GATE_CHECK)) return "waiting";

  if (pr.gateVerdict === "CHANGES_REQUESTED") {
    const verdictAt =
      pr.gateVerdictAt === null ? 0 : new Date(pr.gateVerdictAt).getTime();
    return verdictAt > committedAt ? "needs-fix" : "waiting";
  }

  if (pr.gateVerdict === "APPROVED") {
    const verdictAt =
      pr.gateVerdictAt === null ? 0 : new Date(pr.gateVerdictAt).getTime();
    return verdictAt >= committedAt ? "ready-to-merge" : "waiting";
  }

  // No verdict yet. Silence is never read as either approval or rejection: the review may
  // still be running, or may have failed to finish for reasons unrelated to the code.
  void now;
  return "waiting";
}
