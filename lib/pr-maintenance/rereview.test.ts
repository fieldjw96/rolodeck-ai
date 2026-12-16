// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { OpenPullRequest } from "./pulls";
import {
  lastReviewRequestAt,
  lastStuckReportAt,
  needsAutoMergeArming,
  needsBranchUpdate,
  needsReviewRequest,
  needsStuckReport,
  REVIEW_COMMAND,
  STUCK_AFTER_MS,
  STUCK_MARKER,
  stuckReport,
} from "./rereview";

const VERDICT = "2026-09-13T18:22:32Z";
const COMMIT_AFTER = "2026-09-13T19:42:37Z";
const COMMIT_BEFORE = "2026-09-13T18:17:04Z";

const pr = (over: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
  repo: "fieldjw96/rolodeck-ai",
  number: 127,
  branch: "ticket/121",
  issue: 121,
  lastCommitAt: COMMIT_AFTER,
  gateVerdict: "CHANGES_REQUESTED",
  gateVerdictAt: VERDICT,
  failedChecks: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  autoMergeArmed: true,
  gateCheckFailedAt: null,
  gateCheckOnHead: true,
  isDraft: false,
  ...over,
});

describe("needsReviewRequest", () => {
  // rolodeck-ai#127: a fix Run pushed at 19:42 against a rejection from 18:22 and asked for
  // the re-review through a Windows shell, which rewrote "/review" into a path. The pull
  // request sat for an hour waiting on a review nobody had requested.
  it("asks when the code has moved past the verdict and nobody has asked", () => {
    expect(needsReviewRequest(pr(), null)).toBe(true);
  });

  it("does not ask twice for the same commit", () => {
    expect(needsReviewRequest(pr(), "2026-09-13T19:43:00Z")).toBe(false);
  });

  it("asks again once a newer commit lands after the last request", () => {
    expect(
      needsReviewRequest(
        pr({ lastCommitAt: "2026-09-13T20:10:00Z" }),
        "2026-09-13T19:43:00Z",
      ),
    ).toBe(true);
  });

  it("does not ask when the verdict is newer than the code", () => {
    expect(needsReviewRequest(pr({ lastCommitAt: COMMIT_BEFORE }), null)).toBe(
      false,
    );
  });

  it("does not ask when the Gate has never posted a verdict", () => {
    expect(
      needsReviewRequest(pr({ gateVerdict: null, gateVerdictAt: null }), null),
    ).toBe(false);
  });

  it("asks after an approval that a later commit invalidated", () => {
    expect(needsReviewRequest(pr({ gateVerdict: "APPROVED" }), null)).toBe(
      true,
    );
  });

  it("treats a commit in the same second as the verdict as already reviewed", () => {
    expect(needsReviewRequest(pr({ lastCommitAt: VERDICT }), null)).toBe(false);
  });

  // rolodeck-ai#167 and #168: both approved after their last commit, so every timestamp said
  // the review covered the code, yet both were permanently unmergeable because the Gate check
  // itself sat on a commit a branch update had since moved past.
  it("asks when there is no Gate check on the head, even though the verdict is newer", () => {
    const stuck = pr({
      gateVerdict: "APPROVED",
      lastCommitAt: COMMIT_BEFORE,
      gateCheckOnHead: false,
    });
    expect(needsReviewRequest(stuck, null)).toBe(true);
  });

  it("does not ask twice for a head that still has no check", () => {
    const stuck = pr({ lastCommitAt: COMMIT_BEFORE, gateCheckOnHead: false });
    expect(needsReviewRequest(stuck, "2026-09-13T18:18:00Z")).toBe(false);
  });

  it("asks again when a newer commit lands on a head with no check", () => {
    const stuck = pr({
      lastCommitAt: "2026-09-13T20:10:00Z",
      gateCheckOnHead: false,
    });
    expect(needsReviewRequest(stuck, "2026-09-13T19:43:00Z")).toBe(true);
  });

  it("still leaves a pull request with no verdict alone when it has no check either", () => {
    const fresh = pr({
      gateVerdict: null,
      gateVerdictAt: null,
      gateCheckOnHead: false,
    });
    expect(needsReviewRequest(fresh, null)).toBe(false);
  });

  describe("after the Gate's own check failed", () => {
    const FAILED_AT = "2026-09-14T02:55:34Z";

    it("asks again after the reviewer failed to finish", () => {
      expect(
        needsReviewRequest(
          pr({ gateCheckFailedAt: FAILED_AT }),
          "2026-09-14T02:50:00Z",
        ),
      ).toBe(true);
    });

    it("does not ask twice for the same failure", () => {
      expect(
        needsReviewRequest(
          pr({ gateCheckFailedAt: FAILED_AT }),
          "2026-09-14T02:56:00Z",
        ),
      ).toBe(false);
    });

    it("asks when the reviewer failed and nobody has ever asked", () => {
      expect(
        needsReviewRequest(pr({ gateCheckFailedAt: FAILED_AT }), null),
      ).toBe(true);
    });
  });
});

describe("REVIEW_COMMAND", () => {
  it("is exactly the bare command", () => {
    expect(REVIEW_COMMAND).toBe("/review");
  });
});

describe("needsBranchUpdate", () => {
  it("updates a branch that is merely behind", () => {
    expect(needsBranchUpdate("BEHIND")).toBe(true);
  });

  it("is case-insensitive, because the REST and GraphQL shapes disagree", () => {
    expect(needsBranchUpdate("behind")).toBe(true);
  });

  it.each(["DIRTY", "CLEAN", "BLOCKED", "UNKNOWN", "UNSTABLE"])(
    "leaves %s alone",
    (state) => {
      expect(needsBranchUpdate(state)).toBe(false);
    },
  );
});

describe("needsAutoMergeArming", () => {
  it("arms a pull request nobody has armed", () => {
    expect(needsAutoMergeArming({ autoMergeArmed: false, issue: 121 })).toBe(
      true,
    );
  });

  it("leaves an already-armed pull request alone", () => {
    expect(needsAutoMergeArming({ autoMergeArmed: true, issue: 121 })).toBe(
      false,
    );
  });

  it("does not arm a pull request that closes no issue", () => {
    expect(needsAutoMergeArming({ autoMergeArmed: false, issue: null })).toBe(
      false,
    );
  });
});

describe("reading a pull request's comments", () => {
  const comments = [
    { body: "Looks good to me", createdAt: "2026-09-13T10:00:00Z" },
    { body: "/review", createdAt: "2026-09-13T11:00:00Z" },
    {
      body: `${STUCK_MARKER}\nNothing has happened here since...`,
      createdAt: "2026-09-13T12:00:00Z",
    },
    { body: "/review", createdAt: "2026-09-13T13:00:00Z" },
  ];

  it("takes the latest review request, whoever posted it", () => {
    expect(lastReviewRequestAt(comments)).toBe("2026-09-13T13:00:00Z");
  });

  it("does not count a comment that merely mentions the command", () => {
    const prose = [
      {
        body: "I think we should /review this again",
        createdAt: "2026-09-13T14:00:00Z",
      },
    ];
    expect(lastReviewRequestAt(prose)).toBeNull();
  });

  it("finds its own stuck report by marker", () => {
    expect(lastStuckReportAt(comments)).toBe("2026-09-13T12:00:00Z");
  });

  it("reports nothing when it has never spoken", () => {
    expect(
      lastStuckReportAt([
        { body: "/review", createdAt: "2026-09-13T11:00:00Z" },
      ]),
    ).toBeNull();
  });
});

describe("needsStuckReport", () => {
  const QUIET = "2026-09-13T12:00:00Z";
  const quietFor = (ms: number) => new Date(new Date(QUIET).getTime() + ms);
  const stalled = pr({
    gateVerdict: "APPROVED",
    gateVerdictAt: QUIET,
    lastCommitAt: "2026-09-13T11:30:00Z",
    mergeState: "BLOCKED",
  });

  it("speaks once a waiting pull request has been quiet for the threshold", () => {
    expect(
      needsStuckReport(stalled, null, null, false, quietFor(STUCK_AFTER_MS)),
    ).toBe(true);
  });

  it("stays quiet before the threshold", () => {
    expect(
      needsStuckReport(
        stalled,
        null,
        null,
        false,
        quietFor(STUCK_AFTER_MS - 1000),
      ),
    ).toBe(false);
  });

  it("says nothing while a Run is working on the branch", () => {
    expect(
      needsStuckReport(
        stalled,
        null,
        null,
        true,
        quietFor(STUCK_AFTER_MS * 10),
      ),
    ).toBe(false);
  });

  it("does not repeat itself while the pull request stays quiet", () => {
    const reportedAt = new Date(
      quietFor(STUCK_AFTER_MS).getTime(),
    ).toISOString();
    expect(
      needsStuckReport(
        stalled,
        null,
        reportedAt,
        false,
        quietFor(STUCK_AFTER_MS * 2),
      ),
    ).toBe(false);
  });

  it("speaks again about a fresh stall after something happened in between", () => {
    const moved = pr({
      gateVerdict: "APPROVED",
      gateVerdictAt: "2026-09-14T09:00:00Z",
      lastCommitAt: "2026-09-14T09:00:00Z",
    });
    const now = new Date(
      new Date("2026-09-14T09:00:00Z").getTime() + STUCK_AFTER_MS,
    );
    expect(
      needsStuckReport(moved, null, "2026-09-13T15:00:00Z", false, now),
    ).toBe(true);
  });

  it("counts a review request as progress", () => {
    const askedAt = new Date(
      quietFor(STUCK_AFTER_MS - 1000).getTime(),
    ).toISOString();
    expect(
      needsStuckReport(stalled, askedAt, null, false, quietFor(STUCK_AFTER_MS)),
    ).toBe(false);
  });
});

describe("stuckReport", () => {
  it("carries the marker, so a repeat run can find its own report later", () => {
    expect(stuckReport(pr(), null)).toContain(STUCK_MARKER);
  });

  it("states what it can see rather than what it thinks", () => {
    const body = stuckReport(
      pr({
        gateVerdict: "APPROVED",
        gateCheckOnHead: false,
        mergeState: "BLOCKED",
        failedChecks: [],
      }),
      null,
    );
    expect(body).toContain("APPROVED");
    expect(body).toContain("Gate check on the head commit: no");
    expect(body).toContain("BLOCKED");
    expect(body).toContain("none red");
  });

  it("names the red checks when there are any", () => {
    expect(stuckReport(pr({ failedChecks: ["ci", "perf"] }), null)).toContain(
      "ci, perf",
    );
  });
});
