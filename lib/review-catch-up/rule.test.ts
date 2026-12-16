// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  BASE_BRANCH,
  chooseCatchUpDispatches,
  describeDecision,
  HEAD_SETTLE_MS,
  isCatchUpCandidate,
  MAX_BOT_REFUSAL_RETRIES,
  MAX_DISPATCHES_PER_RUN,
  REVIEW_CHECK_NAME,
  titleTargetsPullRequest,
  type CatchUpPullRequest,
} from "./rule";

/**
 * Ticket #516. The rule decides whether to spend a review, so each of its three conditions is
 * asserted failing alone and passing alone: a condition that silently stopped mattering would
 * either start a review per pull request every 15 minutes or quietly stop catching the stuck
 * ones, and both look like nothing happening.
 */

const NOW = new Date("2026-12-11T12:00:00Z");

/** A pull request that would be dispatched for, so each test can break exactly one thing. */
function eligible(
  overrides: Partial<CatchUpPullRequest> = {},
): CatchUpPullRequest {
  return {
    number: 512,
    draft: false,
    baseRef: BASE_BRANCH,
    headSha: "49614bf",
    headCommittedAt: new Date(NOW.getTime() - 30 * 60 * 1000),
    checkRunNames: ["ci", "build-with-documented-env", "perf"],
    reviewCheckRuns: [],
    latestReviewCheckFailedForActorRefusal: false,
    ...overrides,
  };
}

/** A pull request whose head carries `n` failed `review` checks, the last a bot refusal. */
function botRefused(n: number): Partial<CatchUpPullRequest> {
  return {
    checkRunNames: ["ci", REVIEW_CHECK_NAME],
    reviewCheckRuns: Array.from({ length: n }, () => ({
      conclusion: "failure" as const,
    })),
    latestReviewCheckFailedForActorRefusal: true,
  };
}

function plan(
  pullRequests: CatchUpPullRequest[],
  activeReviewRunTitles: string[] = [],
) {
  return chooseCatchUpDispatches({
    pullRequests,
    activeReviewRunTitles,
    now: NOW,
  });
}

describe("chooseCatchUpDispatches", () => {
  it("dispatches for a pull request that meets every condition", () => {
    const result = plan([eligible()]);

    expect(result.dispatch).toEqual([512]);
    expect(result.decisions).toEqual([
      { pullRequest: 512, dispatch: true, reason: "no-review-check" },
    ]);
  });

  describe("(a) the head commit has settled", () => {
    it("does not dispatch while the head commit is younger than the settle window", () => {
      const result = plan([
        eligible({
          headCommittedAt: new Date(NOW.getTime() - (HEAD_SETTLE_MS - 1_000)),
        }),
      ]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("head-too-new");
    });

    it("treats exactly the settle window as still too new, and a moment past it as settled", () => {
      expect(
        plan([
          eligible({
            headCommittedAt: new Date(NOW.getTime() - HEAD_SETTLE_MS),
          }),
        ]).dispatch,
      ).toEqual([]);

      expect(
        plan([
          eligible({
            headCommittedAt: new Date(NOW.getTime() - (HEAD_SETTLE_MS + 1_000)),
          }),
        ]).dispatch,
      ).toEqual([512]);
    });

    it("dispatches when the head has settled and nothing else is wrong", () => {
      const result = plan([
        eligible({ headCommittedAt: new Date(NOW.getTime() - 11 * 60 * 1000) }),
      ]);

      expect(result.dispatch).toEqual([512]);
    });
  });

  describe("(b) no review check on the head SHA", () => {
    it("does not dispatch when a review check exists, whatever its conclusion", () => {
      const result = plan([
        eligible({ checkRunNames: ["ci", REVIEW_CHECK_NAME] }),
      ]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("review-check-present");
    });

    it("dispatches when the head carries other checks but not the review one", () => {
      expect(
        plan([eligible({ checkRunNames: ["ci", "migrate"] })]).dispatch,
      ).toEqual([512]);
    });

    it("dispatches when the head carries no checks at all", () => {
      expect(plan([eligible({ checkRunNames: [] })]).dispatch).toEqual([512]);
    });
  });

  describe("Ticket #523: a head whose only review check(s) were bot-dispatch refusals", () => {
    it("retries a single failed bot-refusal check", () => {
      const result = plan([eligible(botRefused(1))]);

      expect(result.dispatch).toEqual([512]);
      expect(result.decisions).toEqual([
        { pullRequest: 512, dispatch: true, reason: "retrying-bot-refusal" },
      ]);
    });

    it("does not retry a failed review check that failed for another reason", () => {
      const result = plan([
        eligible({
          checkRunNames: ["ci", REVIEW_CHECK_NAME],
          reviewCheckRuns: [{ conclusion: "failure" }],
          latestReviewCheckFailedForActorRefusal: false,
        }),
      ]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("review-check-present");
    });

    it("does not retry a successful review check", () => {
      const result = plan([
        eligible({
          checkRunNames: ["ci", REVIEW_CHECK_NAME],
          reviewCheckRuns: [{ conclusion: "success" }],
          latestReviewCheckFailedForActorRefusal: false,
        }),
      ]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("review-check-present");
    });

    it("does not retry a review check that is still queued or in progress", () => {
      const result = plan([
        eligible({
          checkRunNames: ["ci", REVIEW_CHECK_NAME],
          reviewCheckRuns: [{ conclusion: null }],
          latestReviewCheckFailedForActorRefusal: false,
        }),
      ]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("review-check-present");
    });

    it("does not retry once a mix of reasons means not every check failed the same way", () => {
      const result = plan([
        eligible({
          checkRunNames: ["ci", REVIEW_CHECK_NAME],
          reviewCheckRuns: [
            { conclusion: "failure" },
            { conclusion: "success" },
          ],
          latestReviewCheckFailedForActorRefusal: false,
        }),
      ]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("review-check-present");
    });

    it(`retries up to ${MAX_BOT_REFUSAL_RETRIES} times, oldest head first`, () => {
      const result = plan([eligible(botRefused(MAX_BOT_REFUSAL_RETRIES))]);

      expect(result.dispatch).toEqual([512]);
      expect(result.decisions[0]!.reason).toBe("retrying-bot-refusal");
    });

    it("stops retrying once the bound is reached, even though the latest is still a bot refusal", () => {
      const result = plan([eligible(botRefused(MAX_BOT_REFUSAL_RETRIES + 1))]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("bot-refusal-retries-exhausted");
    });
  });

  describe("(c) no review already on its way", () => {
    it("does not dispatch when a queued or running review names this pull request", () => {
      const result = plan([eligible()], ["Claude Review #512"]);

      expect(result.dispatch).toEqual([]);
      expect(result.decisions[0]!.reason).toBe("review-already-running");
    });

    it("dispatches when the running reviews are for other pull requests", () => {
      expect(
        plan([eligible()], ["Claude Review #509", "Claude Review #51"])
          .dispatch,
      ).toEqual([512]);
    });
  });

  it("does not dispatch for a draft pull request", () => {
    const result = plan([eligible({ draft: true })]);

    expect(result.dispatch).toEqual([]);
    expect(result.decisions[0]!.reason).toBe("draft");
  });

  it("does not dispatch for a pull request into another base", () => {
    const result = plan([eligible({ baseRef: "ticket/500" })]);

    expect(result.dispatch).toEqual([]);
    expect(result.decisions[0]!.reason).toBe("other-base");
  });

  it(`dispatches for at most ${MAX_DISPATCHES_PER_RUN} pull requests, oldest head first`, () => {
    const minutesAgo = (minutes: number) =>
      new Date(NOW.getTime() - minutes * 60 * 1000);

    const result = plan([
      eligible({ number: 507, headCommittedAt: minutesAgo(30) }),
      eligible({ number: 512, headCommittedAt: minutesAgo(90) }),
      eligible({ number: 506, headCommittedAt: minutesAgo(60) }),
      eligible({ number: 509, headCommittedAt: minutesAgo(120) }),
    ]);

    expect(result.dispatch).toEqual([509, 512, 506]);
    expect(result.decisions.map((decision) => decision.pullRequest)).toEqual([
      509, 512, 506, 507,
    ]);
    expect(result.decisions.at(-1)).toEqual({
      pullRequest: 507,
      dispatch: false,
      reason: "over-the-cap",
    });
  });

  it("does not spend the cap on a pull request it skipped for another reason", () => {
    const minutesAgo = (minutes: number) =>
      new Date(NOW.getTime() - minutes * 60 * 1000);

    const result = plan([
      eligible({ number: 1, headCommittedAt: minutesAgo(100), draft: true }),
      eligible({ number: 2, headCommittedAt: minutesAgo(90) }),
      eligible({ number: 3, headCommittedAt: minutesAgo(80) }),
      eligible({ number: 4, headCommittedAt: minutesAgo(70) }),
      eligible({ number: 5, headCommittedAt: minutesAgo(60) }),
    ]);

    expect(result.dispatch).toEqual([2, 3, 4]);
  });

  it("decides nothing when there are no pull requests", () => {
    expect(plan([])).toEqual({ decisions: [], dispatch: [] });
  });
});

describe("isCatchUpCandidate", () => {
  it("admits an open, non-draft pull request into main", () => {
    expect(isCatchUpCandidate({ draft: false, baseRef: BASE_BRANCH })).toBe(
      true,
    );
  });

  it("rejects a draft, and anything merging elsewhere", () => {
    expect(isCatchUpCandidate({ draft: true, baseRef: BASE_BRANCH })).toBe(
      false,
    );
    expect(isCatchUpCandidate({ draft: false, baseRef: "ticket/500" })).toBe(
      false,
    );
  });
});

describe("titleTargetsPullRequest", () => {
  it("matches a run name ending in the pull request's number", () => {
    expect(titleTargetsPullRequest("Claude Review #512", 512)).toBe(true);
    expect(titleTargetsPullRequest("Claude Review #512 ", 512)).toBe(true);
  });

  it("does not match a longer number ending in the same digits", () => {
    expect(titleTargetsPullRequest("Claude Review #512", 12)).toBe(false);
    expect(titleTargetsPullRequest("Claude Review #512", 2)).toBe(false);
  });

  it("does not match a number that merely appears in the title", () => {
    expect(titleTargetsPullRequest("Claude Review #512: fix #509", 512)).toBe(
      false,
    );
  });
});

describe("describeDecision", () => {
  it("says the pull request number and the reason, for every reason", () => {
    const line = describeDecision({
      pullRequest: 512,
      dispatch: true,
      reason: "no-review-check",
    });

    expect(line).toContain("#512");
    expect(line).toContain("dispatching");

    expect(
      describeDecision({ pullRequest: 1, dispatch: false, reason: "draft" }),
    ).toContain("draft");
    expect(
      describeDecision({
        pullRequest: 1,
        dispatch: false,
        reason: "head-too-new",
      }),
    ).toContain("10 minutes old");

    expect(
      describeDecision({
        pullRequest: 1,
        dispatch: true,
        reason: "retrying-bot-refusal",
      }),
    ).toContain("bot-dispatch refusal");

    expect(
      describeDecision({
        pullRequest: 1,
        dispatch: false,
        reason: "bot-refusal-retries-exhausted",
      }),
    ).toContain("retried");
  });
});
