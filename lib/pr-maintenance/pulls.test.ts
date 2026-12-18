// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  classifyPullRequest,
  closesIssue,
  latestGateVerdict,
  type OpenPullRequest,
} from "./pulls";

const COMMIT = "2026-09-13T18:17:04Z";
const BEFORE = "2026-09-13T18:10:00Z";
const AFTER = "2026-09-13T18:22:32Z";

const pr = (over: Partial<OpenPullRequest> = {}): OpenPullRequest => ({
  repo: "fieldjw96/rolodeck-ai",
  number: 127,
  branch: "ticket/121",
  issue: 121,
  lastCommitAt: COMMIT,
  gateVerdict: null,
  gateVerdictAt: null,
  failedChecks: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  autoMergeArmed: true,
  gateCheckFailedAt: null,
  gateCheckOnHead: true,
  isDraft: false,
  ...over,
});

describe("classifyPullRequest", () => {
  it("sends a Run back when the rejection is newer than the code", () => {
    expect(
      classifyPullRequest(
        pr({ gateVerdict: "CHANGES_REQUESTED", gateVerdictAt: AFTER }),
      ),
    ).toBe("needs-fix");
  });

  it("waits when a fix has already been pushed since the rejection", () => {
    expect(
      classifyPullRequest(
        pr({ gateVerdict: "CHANGES_REQUESTED", gateVerdictAt: BEFORE }),
      ),
    ).toBe("waiting");
  });

  it("treats a verdict landing in the same second as the commit as already answered", () => {
    expect(
      classifyPullRequest(
        pr({ gateVerdict: "CHANGES_REQUESTED", gateVerdictAt: COMMIT }),
      ),
    ).toBe("waiting");
  });

  it("sends a Run back for a red check whatever the Gate said", () => {
    expect(classifyPullRequest(pr({ failedChecks: ["ci"] }))).toBe("needs-fix");
    expect(
      classifyPullRequest(
        pr({
          failedChecks: ["ci"],
          gateVerdict: "APPROVED",
          gateVerdictAt: AFTER,
        }),
      ),
    ).toBe("needs-fix");
  });

  it("calls an approval of current code ready to merge", () => {
    expect(
      classifyPullRequest(
        pr({ gateVerdict: "APPROVED", gateVerdictAt: AFTER }),
      ),
    ).toBe("ready-to-merge");
  });

  it("does not call a stale approval ready to merge", () => {
    expect(
      classifyPullRequest(
        pr({ gateVerdict: "APPROVED", gateVerdictAt: BEFORE }),
      ),
    ).toBe("waiting");
  });

  // An approval whose timestamps cover the code still cannot merge if the Gate check itself
  // sits on a previous head (branch update). That is waiting on a fresh review, not ready.
  it("waits when an approval covers the code but the Gate check is not on the head", () => {
    expect(
      classifyPullRequest(
        pr({
          gateVerdict: "APPROVED",
          gateVerdictAt: AFTER,
          gateCheckOnHead: false,
        }),
      ),
    ).toBe("waiting");
  });

  it("waits when there is no verdict at all", () => {
    expect(classifyPullRequest(pr())).toBe("waiting");
    expect(
      classifyPullRequest(pr({ gateVerdict: null, gateVerdictAt: null })),
    ).toBe("waiting");
  });

  it("sends a Run back to a conflicting pull request even when the Gate approved it", () => {
    expect(
      classifyPullRequest(
        pr({
          mergeable: "CONFLICTING",
          gateVerdict: "APPROVED",
          gateVerdictAt: AFTER,
        }),
      ),
    ).toBe("needs-fix");
  });

  // GitHub reports UNKNOWN while it is still working the answer out. Treating that as a
  // conflict would send a Run at every pull request the moment it opened.
  it("does not treat UNKNOWN as a conflict", () => {
    expect(
      classifyPullRequest(
        pr({
          mergeable: "UNKNOWN",
          gateVerdict: "APPROVED",
          gateVerdictAt: AFTER,
        }),
      ),
    ).toBe("ready-to-merge");
  });

  // A pull request can show APPROVED and BLOCKED at the same time when the Gate's own
  // re-review exhausted its turn budget and posted a red `review` check rather than a
  // verdict. That is not a statement about the code.
  it("does not send a Run when only the Gate's own check failed", () => {
    expect(classifyPullRequest(pr({ failedChecks: ["review"] }))).toBe(
      "waiting",
    );
  });

  it("still sends a Run when a real check failed alongside it", () => {
    expect(classifyPullRequest(pr({ failedChecks: ["review", "ci"] }))).toBe(
      "needs-fix",
    );
  });

  it("a conflict outranks a failed Gate check", () => {
    expect(
      classifyPullRequest(
        pr({ failedChecks: ["review"], mergeable: "CONFLICTING" }),
      ),
    ).toBe("needs-fix");
  });
});

describe("closesIssue", () => {
  it.each([
    ["Closes #121", 121],
    ["closes #7", 7],
    ["Fixes #42 and more", 42],
    ["Resolves #9.", 9],
  ])("reads %s", (body, expected) => {
    expect(closesIssue(body)).toBe(expected);
  });

  it("returns null when the body names no issue", () => {
    expect(closesIssue("A pull request that forgot to say.")).toBeNull();
  });

  // "#121" alone is how people reference an issue in passing, not how they close one.
  it("does not treat a bare reference as a close", () => {
    expect(closesIssue("Related to #121 but does not close it")).toBeNull();
  });
});

describe("latestGateVerdict", () => {
  const review = (login: string, state: string, at: string) => ({
    author: { login },
    state,
    submittedAt: at,
  });

  // GraphQL author.login for the Gate is "github-actions", not the REST form
  // "github-actions[bot]". Matching the REST login would miss every real verdict.
  it("takes the Gate's latest verdict", () => {
    const v = latestGateVerdict(
      [
        review("github-actions", "CHANGES_REQUESTED", BEFORE),
        review("github-actions", "APPROVED", AFTER),
      ],
      "github-actions",
    );
    expect(v).toEqual({ state: "APPROVED", at: AFTER });
  });

  it("does not match the REST [bot] login form against a GraphQL author", () => {
    expect(
      latestGateVerdict(
        [review("github-actions", "APPROVED", AFTER)],
        "github-actions[bot]",
      ),
    ).toBeNull();
  });

  it("ignores COMMENTED", () => {
    const v = latestGateVerdict(
      [
        review("github-actions", "CHANGES_REQUESTED", BEFORE),
        review("github-actions", "COMMENTED", AFTER),
      ],
      "github-actions",
    );
    expect(v).toEqual({ state: "CHANGES_REQUESTED", at: BEFORE });
  });

  it("ignores other reviewers", () => {
    expect(
      latestGateVerdict(
        [review("someone", "APPROVED", AFTER)],
        "github-actions",
      ),
    ).toBeNull();
  });

  it("returns null when the Gate has not reviewed", () => {
    expect(latestGateVerdict([], "github-actions")).toBeNull();
  });

  it("survives a review whose author GitHub reports as null", () => {
    const reviews = [{ author: null, state: "APPROVED", submittedAt: AFTER }];
    expect(latestGateVerdict(reviews, "github-actions")).toBeNull();
  });
});
