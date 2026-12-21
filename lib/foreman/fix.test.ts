import { describe, expect, it } from "vitest";

import {
  FIX_MARKER,
  GATE_CHECK,
  GATE_FINDING_AUTHORS,
  GATE_REVIEWERS,
  MAX_FIX_ATTEMPTS,
  NEEDS_FIX_FOR_MINUTES,
  isGateFindingAuthor,
  isGateReviewer,
} from "./config";
import {
  buildFixPrompt,
  claimComment,
  classifyPullRequest,
  closesIssue,
  codeChecks,
  countFixAttempts,
  decideFix,
  fixClaimVerdict,
  gateRejectionIsCurrent,
  isFailedCheck,
  latestGateVerdict,
  needsFixSince,
  needsReviewRequest,
  orderCandidates,
  pullRequestRowSchema,
  settleOutcome,
  toPullRequest,
  waitedLongEnough,
  type FixTicket,
  type OpenPullRequest,
} from "./fix";
import { STATUS } from "./labels";

const NOW = new Date("2026-12-16T12:00:00.000Z");
const REPO = "fieldjw96/rolodeck-ai";

const minutesAgo = (minutes: number): string =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();

/** A pull request nobody has any complaint about: green, unreviewed, mergeable. */
function pull(overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    number: 600,
    branch: "ticket/599",
    baseBranch: "main",
    headSha: "a".repeat(40),
    issue: 599,
    lastCommitAt: minutesAgo(120),
    gateVerdict: null,
    gateVerdictAt: null,
    failedChecks: [],
    mergeable: "MERGEABLE",
    ...overrides,
  };
}

function ticket(overrides: Partial<FixTicket> = {}): FixTicket {
  return {
    number: 599,
    labels: ["lane:claude", STATUS.review],
    comments: [],
    ...overrides,
  };
}

const red = (name: string, minutes: number) => ({
  name,
  completedAt: minutesAgo(minutes),
});

describe("the fix constants mirrored from the laptop Foreman", () => {
  it("matches foreman's marker, check name and attempt cap", () => {
    expect(FIX_MARKER).toBe("<!-- foreman:fix-run -->");
    expect(GATE_CHECK).toBe("review");
    expect(MAX_FIX_ATTEMPTS).toBe(3);
    expect(NEEDS_FIX_FOR_MINUTES).toBe(20);
  });

  it("recognises the Gate by the login GITHUB_TOKEN actually posts under", () => {
    // The #507 finding of 10 December: `"github-actions"` alone never matched a real review.
    expect(GATE_REVIEWERS).toContain("github-actions[bot]");
    expect(isGateReviewer("github-actions[bot]")).toBe(true);
    expect(isGateReviewer("github-actions")).toBe(true);
    expect(isGateReviewer("fieldjw96")).toBe(false);
    expect(isGateReviewer(null)).toBe(false);
    expect(isGateReviewer(undefined)).toBe(false);
  });

  it("recognises Gate inline findings by the Claude App login that posts them", () => {
    // Verdicts are github-actions[bot]; line notes are claude[bot] via the inline-comment tool.
    expect(GATE_FINDING_AUTHORS).toContain("claude[bot]");
    expect(GATE_FINDING_AUTHORS).toContain("github-actions[bot]");
    expect(isGateFindingAuthor("claude[bot]")).toBe(true);
    expect(isGateFindingAuthor("claude")).toBe(true);
    expect(isGateFindingAuthor("github-actions[bot]")).toBe(true);
    expect(isGateFindingAuthor("cursor[bot]")).toBe(false);
    expect(isGateFindingAuthor(null)).toBe(false);
  });
});

describe("closesIssue", () => {
  it("accepts every closing keyword claude-review.yml accepts, in any case", () => {
    for (const body of [
      "Closes #512",
      "closes #512",
      "Close #512",
      "Closed #512",
      "Fixes #512",
      "Fix #512",
      "Fixed #512",
      "Resolves #512",
      "Resolve #512",
      "Resolved #512",
      "Some prose.\n\nCLOSES #512\n",
    ]) {
      expect(closesIssue(body)).toBe(512);
    }
  });

  it("reads nothing out of a body that links no Ticket", () => {
    expect(closesIssue("")).toBeNull();
    expect(closesIssue("See #512 for context")).toBeNull();
    expect(closesIssue("This supersedes #512")).toBeNull();
  });
});

describe("latestGateVerdict", () => {
  it("takes the Gate's last APPROVED or CHANGES_REQUESTED and ignores comments", () => {
    const verdict = latestGateVerdict([
      {
        author: { login: "github-actions[bot]" },
        state: "CHANGES_REQUESTED",
        submittedAt: minutesAgo(90),
      },
      {
        author: { login: "github-actions[bot]" },
        state: "COMMENTED",
        submittedAt: minutesAgo(60),
      },
      {
        author: { login: "github-actions[bot]" },
        state: "APPROVED",
        submittedAt: minutesAgo(30),
      },
    ]);
    expect(verdict).toEqual({ state: "APPROVED", at: minutesAgo(30) });
  });

  it("ignores a review by anybody but the Gate", () => {
    expect(
      latestGateVerdict([
        {
          author: { login: "fieldjw96" },
          state: "CHANGES_REQUESTED",
          submittedAt: minutesAgo(30),
        },
        { author: null, state: "APPROVED", submittedAt: minutesAgo(20) },
      ]),
    ).toBeNull();
  });
});

describe("isFailedCheck", () => {
  it("counts the three conclusions claude-review.yml counts as red", () => {
    expect(isFailedCheck({ conclusion: "FAILURE" })).toBe(true);
    // The #507 finding of 10 December: a job that hangs is stopped, not failed.
    expect(isFailedCheck({ conclusion: "TIMED_OUT" })).toBe(true);
    expect(isFailedCheck({ conclusion: "CANCELLED" })).toBe(true);
  });

  it("does not count a success, a skip, or a check still running", () => {
    expect(isFailedCheck({ conclusion: "SUCCESS" })).toBe(false);
    expect(isFailedCheck({ conclusion: "SKIPPED" })).toBe(false);
    expect(isFailedCheck({ conclusion: "NEUTRAL" })).toBe(false);
    expect(isFailedCheck({ conclusion: null, state: null })).toBe(false);
    expect(isFailedCheck({})).toBe(false);
  });

  it("reads a non-Actions status context by its state, by exclusion", () => {
    expect(isFailedCheck({ state: "SUCCESS" })).toBe(false);
    expect(isFailedCheck({ state: "PENDING" })).toBe(false);
    expect(isFailedCheck({ state: "EXPECTED" })).toBe(false);
    expect(isFailedCheck({ state: "ERROR" })).toBe(true);
    expect(isFailedCheck({ state: "FAILURE" })).toBe(true);
  });
});

describe("classifyPullRequest", () => {
  it("always needs a fix when the branch conflicts, however green and approved", () => {
    expect(
      classifyPullRequest(
        pull({
          mergeable: "CONFLICTING",
          gateVerdict: "APPROVED",
          gateVerdictAt: minutesAgo(10),
        }),
      ),
    ).toBe("needs-fix");
  });

  it("never reads UNKNOWN mergeability as either answer", () => {
    expect(classifyPullRequest(pull({ mergeable: "UNKNOWN" }))).toBe("waiting");
  });

  it("needs a fix when a code check is red", () => {
    expect(classifyPullRequest(pull({ failedChecks: [red("ci", 30)] }))).toBe(
      "needs-fix",
    );
  });

  it("is waiting, not broken, when only the Gate's own check is red", () => {
    expect(
      classifyPullRequest(pull({ failedChecks: [red(GATE_CHECK, 30)] })),
    ).toBe("waiting");
  });

  it("needs a fix when a code check is red alongside the Gate's own", () => {
    expect(
      classifyPullRequest(
        pull({ failedChecks: [red(GATE_CHECK, 30), red("ci", 30)] }),
      ),
    ).toBe("needs-fix");
  });

  it("needs a fix for a rejection strictly newer than the last commit", () => {
    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: minutesAgo(60),
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: minutesAgo(30),
        }),
      ),
    ).toBe("needs-fix");
  });

  it("treats a rejection older than, or level with, the code as already answered", () => {
    const at = minutesAgo(60);
    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: minutesAgo(30),
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: minutesAgo(60),
        }),
      ),
    ).toBe("waiting");
    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: at,
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: at,
        }),
      ),
    ).toBe("waiting");
  });

  it("is ready to merge on an approval no older than the code", () => {
    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: minutesAgo(60),
          gateVerdict: "APPROVED",
          gateVerdictAt: minutesAgo(30),
        }),
      ),
    ).toBe("ready-to-merge");
  });

  it("waits on silence, which is neither approval nor rejection", () => {
    expect(classifyPullRequest(pull())).toBe("waiting");
  });
});

describe("needsFixSince", () => {
  it("dates a red check from when it concluded", () => {
    expect(needsFixSince(pull({ failedChecks: [red("ci", 45)] }), null)).toBe(
      minutesAgo(45),
    );
  });

  it("takes the newest complaint, so a fresh one restarts the wait", () => {
    expect(
      needsFixSince(
        pull({
          failedChecks: [red("ci", 90), red("perf", 5)],
        }),
        null,
      ),
    ).toBe(minutesAgo(5));
  });

  it("ignores the Gate's own check when dating the complaint", () => {
    expect(
      needsFixSince(
        pull({ failedChecks: [red("ci", 45), red(GATE_CHECK, 1)] }),
        null,
      ),
    ).toBe(minutesAgo(45));
  });

  it("dates a conflict from the later of the two sides", () => {
    expect(
      needsFixSince(
        pull({ mergeable: "CONFLICTING", lastCommitAt: minutesAgo(300) }),
        minutesAgo(40),
      ),
    ).toBe(minutesAgo(40));
  });

  it("falls back to the branch's own last commit when the base cannot be read", () => {
    expect(
      needsFixSince(
        pull({ mergeable: "CONFLICTING", lastCommitAt: minutesAgo(300) }),
        null,
      ),
    ).toBe(minutesAgo(300));
  });

  it("dates a status context with no completedAt from the commit it hangs off", () => {
    expect(
      needsFixSince(
        pull({
          lastCommitAt: minutesAgo(70),
          failedChecks: [{ name: "vercel", completedAt: null }],
        }),
        null,
      ),
    ).toBe(minutesAgo(70));
  });

  it("is null for a pull request that needs no fix", () => {
    expect(needsFixSince(pull(), null)).toBeNull();
  });
});

describe("waitedLongEnough", () => {
  it("is inclusive at twenty minutes and false below it", () => {
    expect(waitedLongEnough(minutesAgo(20), NOW)).toBe(true);
    expect(waitedLongEnough(minutesAgo(21), NOW)).toBe(true);
    expect(waitedLongEnough(minutesAgo(19), NOW)).toBe(false);
  });
});

describe("countFixAttempts", () => {
  it("counts every fix-run marker, whichever host wrote it", () => {
    expect(
      countFixAttempts([
        { body: `${FIX_MARKER}\nSending a Run back to pull request #600: ...` },
        { body: "<!-- foreman:run-failed -->\nRun ended ..." },
        { body: `${FIX_MARKER}\nSending a Run back to pull request #600: ...` },
      ]),
    ).toBe(2);
  });
});

describe("decideFix", () => {
  const broken = pull({ failedChecks: [red("ci", 45)] });

  it("fixes a pull request broken for longer than the backup wait", () => {
    const decision = decideFix(
      { pullRequest: broken, ticket: ticket(), baseLastCommitAt: null },
      NOW,
    );
    expect(decision.action).toBe("fix");
    expect(decision.attempts).toBe(0);
    expect(decision.since).toBe(minutesAgo(45));
  });

  it("waits out the twenty minutes before acting", () => {
    const decision = decideFix(
      {
        pullRequest: pull({ failedChecks: [red("ci", 5)] }),
        ticket: ticket(),
        baseLastCommitAt: null,
      },
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain("5 minute(s)");
    expect(decision.why).toContain("the backup waits 20");
  });

  it("leaves a Ticket another host is running alone", () => {
    const decision = decideFix(
      {
        pullRequest: broken,
        ticket: ticket({ labels: ["lane:claude", STATUS.running] }),
        baseLastCommitAt: null,
      },
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain(STATUS.running);
  });

  it("leaves a Ticket that has already been handed to a human alone", () => {
    const decision = decideFix(
      {
        pullRequest: broken,
        ticket: ticket({ labels: ["lane:claude", STATUS.needsHuman] }),
        baseLastCommitAt: null,
      },
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain(STATUS.needsHuman);
  });

  it("asks for a human at the shared cap, counting both hosts' markers", () => {
    const decision = decideFix(
      {
        pullRequest: broken,
        ticket: ticket({
          comments: Array.from({ length: MAX_FIX_ATTEMPTS }, () => ({
            body: `${FIX_MARKER}\nSending a Run back`,
          })),
        }),
        baseLastCommitAt: null,
      },
      NOW,
    );
    expect(decision.action).toBe("needs-human");
    expect(decision.attempts).toBe(MAX_FIX_ATTEMPTS);
  });

  it("still fixes on the last attempt below the cap", () => {
    const decision = decideFix(
      {
        pullRequest: broken,
        ticket: ticket({
          comments: Array.from({ length: MAX_FIX_ATTEMPTS - 1 }, () => ({
            body: FIX_MARKER,
          })),
        }),
        baseLastCommitAt: null,
      },
      NOW,
    );
    expect(decision.action).toBe("fix");
  });

  it("checks the wait before the cap, so a fresh break is never sent to a human", () => {
    const decision = decideFix(
      {
        pullRequest: pull({ failedChecks: [red("ci", 2)] }),
        ticket: ticket({
          comments: Array.from({ length: MAX_FIX_ATTEMPTS }, () => ({
            body: FIX_MARKER,
          })),
        }),
        baseLastCommitAt: null,
      },
      NOW,
    );
    expect(decision.action).toBe("skip");
  });

  it("skips a pull request with no Ticket, and one whose Ticket is not open", () => {
    expect(
      decideFix(
        {
          pullRequest: pull({ issue: null }),
          ticket: null,
          baseLastCommitAt: null,
        },
        NOW,
      ).action,
    ).toBe("skip");
    expect(
      decideFix(
        { pullRequest: broken, ticket: null, baseLastCommitAt: null },
        NOW,
      ).why,
    ).toContain("not an open Ticket");
  });

  it("skips a pull request that is only waiting on the Gate's own red check", () => {
    const decision = decideFix(
      {
        pullRequest: pull({ failedChecks: [red(GATE_CHECK, 600)] }),
        ticket: ticket(),
        baseLastCommitAt: null,
      },
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain("waiting");
  });

  it("acts on a github-actions[bot] rejection newer than the last commit", () => {
    const rejected = toPullRequest(
      pullRequestRowSchema.parse({
        number: 600,
        headRefName: "ticket/599",
        headRefOid: "b".repeat(40),
        baseRefName: "main",
        body: "Closes #599",
        commits: [{ committedDate: minutesAgo(120) }],
        reviews: [
          {
            author: { login: "github-actions[bot]" },
            state: "CHANGES_REQUESTED",
            submittedAt: minutesAgo(40),
          },
        ],
        statusCheckRollup: [{ name: "ci", conclusion: "SUCCESS" }],
        mergeable: "MERGEABLE",
      }),
    );
    expect(rejected.gateVerdict).toBe("CHANGES_REQUESTED");
    expect(
      decideFix(
        { pullRequest: rejected, ticket: ticket(), baseLastCommitAt: null },
        NOW,
      ).action,
    ).toBe("fix");
  });
});

describe("fixClaimVerdict", () => {
  const held = {
    labels: ["lane:claude", STATUS.running],
    markersBefore: 1,
    markersAfter: 2,
    claimedHead: "a".repeat(40),
    headNow: "a".repeat(40),
  };

  it("holds when the label stuck, one marker appeared and the head has not moved", () => {
    expect(fixClaimVerdict(held)).toEqual({ held: true });
  });

  it("holds when the pull request could not be re-read", () => {
    expect(fixClaimVerdict({ ...held, headNow: null })).toEqual({ held: true });
  });

  it("loses the claim when something took status:running off the Ticket", () => {
    const verdict = fixClaimVerdict({
      ...held,
      labels: ["lane:claude", STATUS.review],
    });
    expect(verdict.held).toBe(false);
    expect(verdict.held === false && verdict.why).toContain(STATUS.running);
  });

  it("loses the claim when a second fix marker appeared in the same window", () => {
    const verdict = fixClaimVerdict({ ...held, markersAfter: 3 });
    expect(verdict.held).toBe(false);
    expect(verdict.held === false && verdict.why).toContain("another host");
  });

  it("loses the claim when the branch tip moved under it", () => {
    const verdict = fixClaimVerdict({ ...held, headNow: "c".repeat(40) });
    expect(verdict.held).toBe(false);
    expect(verdict.held === false && verdict.why).toContain("head moved");
  });
});

describe("claimComment", () => {
  it("names only the code checks when the Gate's own check is red too", () => {
    const body = claimComment(
      pull({ failedChecks: [red(GATE_CHECK, 10), red("ci", 10)] }),
      "https://github.com/x/y/actions/runs/1",
    );
    expect(body.startsWith(FIX_MARKER)).toBe(true);
    expect(body).toContain("checks are red (ci)");
    expect(body).not.toContain(GATE_CHECK);
  });

  it("says the Gate asked for changes when no code check is red", () => {
    const body = claimComment(
      pull({
        failedChecks: [red(GATE_CHECK, 10)],
        gateVerdict: "CHANGES_REQUESTED",
        gateVerdictAt: minutesAgo(10),
      }),
      null,
    );
    expect(body).toContain("the review Gate asked for changes.");
    expect(body).not.toContain("Run: ");
  });

  it("says the branch no longer merges when it conflicts", () => {
    expect(claimComment(pull({ mergeable: "CONFLICTING" }), null)).toContain(
      "it no longer merges into the base branch.",
    );
  });
});

describe("buildFixPrompt", () => {
  it("names only the code checks, never the Gate's own", () => {
    const prompt = buildFixPrompt({
      repo: REPO,
      pullRequest: pull({
        failedChecks: [red(GATE_CHECK, 10), red("ci", 10), red("perf", 10)],
      }),
      issue: 599,
      findings: "",
      checkLog: "npm ERR! test failed",
    });
    expect(prompt).toContain("These required checks are red: ci, perf.");
    expect(prompt).not.toContain(`red: ${GATE_CHECK}`);
    expect(prompt).toContain("npm ERR! test failed");
  });

  it("carries the conflict instructions when the branch conflicts", () => {
    const prompt = buildFixPrompt({
      repo: REPO,
      pullRequest: pull({ mergeable: "CONFLICTING" }),
      issue: 599,
      findings: "",
      checkLog: "",
    });
    expect(prompt).toContain('no longer merges into "main"');
    expect(prompt).toContain("git merge origin/main");
    expect(prompt).toContain("_journal.json");
  });

  it("carries the Gate's findings when they are given, and the right PR and Ticket", () => {
    const prompt = buildFixPrompt({
      repo: REPO,
      pullRequest: pull(),
      issue: 599,
      findings: "The claim is never re-verified after writing status:running.",
      checkLog: "",
    });
    expect(prompt).toContain("The review Gate asked for changes:");
    expect(prompt).toContain("never re-verified");
    expect(prompt).toContain("Pull request #600 in fieldjw96/rolodeck-ai");
    expect(prompt).toContain("closes issue #599");
    expect(prompt).toContain("Do not open a second pull request.");
  });

  it("tells the Run not to ask for its own review, because the workflow dispatches one", () => {
    const prompt = buildFixPrompt({
      repo: REPO,
      pullRequest: pull(),
      issue: 599,
      findings: "",
      checkLog: "",
    });
    expect(prompt).toContain("Do not ask for a review yourself.");
    expect(prompt).not.toContain("/review");
  });
});

describe("gateRejectionIsCurrent", () => {
  it("is true only for a rejection strictly newer than the last commit", () => {
    expect(
      gateRejectionIsCurrent(
        pull({
          lastCommitAt: minutesAgo(60),
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: minutesAgo(30),
        }),
      ),
    ).toBe(true);
    // The #507 nit: an old rejection must not reach the prompt, or the Run is sent to change
    // code that was changed in answer to it.
    expect(
      gateRejectionIsCurrent(
        pull({
          lastCommitAt: minutesAgo(30),
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: minutesAgo(60),
        }),
      ),
    ).toBe(false);
    expect(
      gateRejectionIsCurrent(
        pull({ gateVerdict: "APPROVED", gateVerdictAt: minutesAgo(1) }),
      ),
    ).toBe(false);
  });
});

describe("settleOutcome", () => {
  it("sends a Ticket to status:review when the branch moved", () => {
    const outcome = settleOutcome({
      headBefore: "a".repeat(40),
      headAfter: "b".repeat(40),
      conclusion: "success",
    });
    expect(outcome).toEqual({
      status: STATUS.review,
      newCommit: true,
      why: "the fix pushed bbbbbbb",
    });
  });

  it("sends it to status:review when the fix failed, timed out or never ran", () => {
    for (const conclusion of ["failure", "cancelled", "skipped"] as const) {
      const outcome = settleOutcome({
        headBefore: "a".repeat(40),
        headAfter: "a".repeat(40),
        conclusion,
      });
      expect(outcome.status).toBe(STATUS.review);
      expect(outcome.newCommit).toBe(false);
    }
    expect(
      settleOutcome({
        headBefore: "a".repeat(40),
        headAfter: null,
        conclusion: "cancelled",
      }).why,
    ).toContain("cancelled or timed out");
  });

  it("never leaves the Ticket at status:running", () => {
    for (const conclusion of [
      "success",
      "failure",
      "cancelled",
      "skipped",
    ] as const) {
      expect(
        settleOutcome({
          headBefore: "a".repeat(40),
          headAfter: null,
          conclusion,
        }).status,
      ).not.toBe(STATUS.running);
    }
  });
});

describe("needsReviewRequest", () => {
  it("is false when something already asked since the fix started", () => {
    expect(
      needsReviewRequest(
        [{ body: "/review", createdAt: minutesAgo(5) }],
        minutesAgo(30),
      ),
    ).toBe(false);
  });

  it("is true when the only /review predates the fix, or merely mentions it", () => {
    expect(
      needsReviewRequest(
        [{ body: "/review", createdAt: minutesAgo(90) }],
        minutesAgo(30),
      ),
    ).toBe(true);
    expect(
      needsReviewRequest(
        [{ body: "please /review this", createdAt: minutesAgo(5) }],
        minutesAgo(30),
      ),
    ).toBe(true);
  });
});

describe("toPullRequest and orderCandidates", () => {
  it("reduces a gh row, reading the Ticket, the head and the red checks off it", () => {
    const row = pullRequestRowSchema.parse({
      number: 601,
      headRefName: "ticket/599",
      headRefOid: "d".repeat(40),
      baseRefName: "main",
      body: "Fixes #599\n\n🤖",
      commits: [
        { committedDate: minutesAgo(200) },
        { committedDate: minutesAgo(100) },
      ],
      reviews: [],
      statusCheckRollup: [
        { name: "ci", conclusion: "TIMED_OUT", completedAt: minutesAgo(30) },
        { name: GATE_CHECK, conclusion: "FAILURE", completedAt: minutesAgo(5) },
        { context: "vercel", state: "SUCCESS" },
      ],
      mergeable: "CONFLICTING",
    });
    const reduced = toPullRequest(row);
    expect(reduced.issue).toBe(599);
    expect(reduced.headSha).toBe("d".repeat(40));
    expect(reduced.lastCommitAt).toBe(minutesAgo(100));
    expect(reduced.failedChecks.map((check) => check.name)).toEqual([
      "ci",
      GATE_CHECK,
    ]);
    expect(codeChecks(reduced).map((check) => check.name)).toEqual(["ci"]);
    expect(reduced.mergeable).toBe("CONFLICTING");
  });

  it("refuses a row GitHub has changed the shape of", () => {
    expect(() =>
      pullRequestRowSchema.parse({ number: 601, headRefName: "ticket/599" }),
    ).toThrow();
  });

  it("drops the pull requests that close no Ticket and takes the oldest first", () => {
    const ordered = orderCandidates([
      pull({ number: 610, issue: 609 }),
      pull({ number: 605, issue: null }),
      pull({ number: 602, issue: 601 }),
    ]);
    expect(ordered.map((candidate) => candidate.number)).toEqual([602, 610]);
  });
});
