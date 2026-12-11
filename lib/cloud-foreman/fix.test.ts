// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  BACKUP_DELAY_MINUTES,
  FIX_MARKER,
  GATE_CHECK,
  MAX_FIX_ATTEMPTS,
  STATUS,
  type FixCandidate,
  type OpenPullRequest,
  buildFixPrompt,
  claimComment,
  classifyPullRequest,
  closesIssue,
  countFixAttempts,
  decideFix,
  latestGateVerdict,
  minutesWaited,
  needsFixSince,
  needsReviewRequest,
  orderCandidates,
  pullRequestRowSchema,
  settleOutcome,
  statusOf,
  toPullRequest,
  waitedLongEnough,
} from "./fix";

const NOW = new Date("2026-12-10T12:00:00Z");
const minutesAgo = (n: number): string =>
  new Date(NOW.getTime() - n * 60_000).toISOString();

function pull(overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    number: 12,
    branch: "ticket/7",
    baseBranch: "main",
    headSha: "a".repeat(40),
    issue: 7,
    lastCommitAt: minutesAgo(90),
    gateVerdict: null,
    gateVerdictAt: null,
    failedChecks: [],
    mergeable: "MERGEABLE",
    ...overrides,
  };
}

function candidate(overrides: {
  pullRequest?: Partial<OpenPullRequest>;
  labels?: string[];
  comments?: { body: string }[];
  baseLastCommitAt?: string | null;
}): FixCandidate {
  return {
    pullRequest: pull(overrides.pullRequest),
    ticket: {
      number: 7,
      labels: overrides.labels ?? [STATUS.review],
      comments: overrides.comments ?? [],
    },
    baseLastCommitAt: overrides.baseLastCommitAt ?? minutesAgo(120),
  };
}

describe("closesIssue", () => {
  it("reads the Ticket out of Closes, Fixes and Resolves, whatever the case", () => {
    expect(closesIssue("Closes #497")).toBe(497);
    expect(closesIssue("body\n\nfixes #12\n")).toBe(12);
    expect(closesIssue("RESOLVES #3")).toBe(3);
  });

  it("is null for a pull request that closes nothing", () => {
    expect(closesIssue("No Ticket here, see #497 for context")).toBeNull();
    expect(closesIssue("")).toBeNull();
  });
});

describe("latestGateVerdict", () => {
  it("takes the last APPROVED or CHANGES_REQUESTED from the Gate alone", () => {
    const verdict = latestGateVerdict([
      {
        author: { login: "github-actions" },
        state: "CHANGES_REQUESTED",
        submittedAt: "2026-12-10T10:00:00Z",
      },
      {
        author: { login: "jack" },
        state: "APPROVED",
        submittedAt: "2026-12-10T11:00:00Z",
      },
      {
        author: { login: "github-actions" },
        state: "COMMENTED",
        submittedAt: "2026-12-10T11:30:00Z",
      },
    ]);
    expect(verdict).toEqual({
      state: "CHANGES_REQUESTED",
      at: "2026-12-10T10:00:00Z",
    });
  });

  it("is null when the Gate has said nothing that counts", () => {
    expect(
      latestGateVerdict([
        {
          author: { login: "github-actions" },
          state: "COMMENTED",
          submittedAt: "2026-12-10T10:00:00Z",
        },
      ]),
    ).toBeNull();
  });
});

describe("classifyPullRequest", () => {
  it("calls a conflicting pull request needs-fix however green and approved it is", () => {
    const pr = pull({
      mergeable: "CONFLICTING",
      gateVerdict: "APPROVED",
      gateVerdictAt: minutesAgo(10),
    });
    expect(classifyPullRequest(pr, NOW)).toBe("needs-fix");
  });

  it("never reads UNKNOWN mergeability as a conflict", () => {
    expect(classifyPullRequest(pull({ mergeable: "UNKNOWN" }), NOW)).toBe(
      "waiting",
    );
  });

  it("calls a red code check needs-fix", () => {
    const pr = pull({
      failedChecks: [{ name: "ci", completedAt: minutesAgo(30) }],
    });
    expect(classifyPullRequest(pr, NOW)).toBe("needs-fix");
  });

  it("calls the Gate's own red check waiting, not needs-fix", () => {
    const pr = pull({
      failedChecks: [{ name: GATE_CHECK, completedAt: minutesAgo(30) }],
    });
    expect(classifyPullRequest(pr, NOW)).toBe("waiting");
  });

  it("still fixes a code check that went red alongside the Gate's own", () => {
    const pr = pull({
      failedChecks: [
        { name: GATE_CHECK, completedAt: minutesAgo(30) },
        { name: "ci", completedAt: minutesAgo(31) },
      ],
    });
    expect(classifyPullRequest(pr, NOW)).toBe("needs-fix");
  });

  it("counts a CHANGES_REQUESTED verdict only when it is strictly newer than the commit", () => {
    const committedAt = minutesAgo(60);
    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: committedAt,
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: minutesAgo(30),
        }),
        NOW,
      ),
    ).toBe("needs-fix");

    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: committedAt,
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: committedAt,
        }),
        NOW,
      ),
    ).toBe("waiting");

    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: minutesAgo(30),
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: minutesAgo(60),
        }),
        NOW,
      ),
    ).toBe("waiting");
  });

  it("calls an approval of the current code ready-to-merge, and a stale one waiting", () => {
    const committedAt = minutesAgo(60);
    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: committedAt,
          gateVerdict: "APPROVED",
          gateVerdictAt: committedAt,
        }),
        NOW,
      ),
    ).toBe("ready-to-merge");
    expect(
      classifyPullRequest(
        pull({
          lastCommitAt: committedAt,
          gateVerdict: "APPROVED",
          gateVerdictAt: minutesAgo(90),
        }),
        NOW,
      ),
    ).toBe("waiting");
  });

  it("treats silence as waiting, never as either verdict", () => {
    expect(classifyPullRequest(pull(), NOW)).toBe("waiting");
  });
});

describe("needsFixSince", () => {
  it("is null for anything that does not need a fix", () => {
    expect(needsFixSince(pull(), minutesAgo(10), NOW)).toBeNull();
  });

  it("dates a red check from when the check finished", () => {
    const pr = pull({
      failedChecks: [{ name: "ci", completedAt: minutesAgo(25) }],
    });
    expect(needsFixSince(pr, minutesAgo(200), NOW)).toBe(minutesAgo(25));
  });

  it("dates a check with no completedAt from the commit it is attached to", () => {
    const pr = pull({
      lastCommitAt: minutesAgo(50),
      failedChecks: [{ name: "vercel", completedAt: null }],
    });
    expect(needsFixSince(pr, minutesAgo(200), NOW)).toBe(minutesAgo(50));
  });

  it("dates a conflict from the newer of the two sides", () => {
    const pr = pull({ lastCommitAt: minutesAgo(90), mergeable: "CONFLICTING" });
    expect(needsFixSince(pr, minutesAgo(40), NOW)).toBe(minutesAgo(40));
    expect(needsFixSince(pr, minutesAgo(200), NOW)).toBe(minutesAgo(90));
  });

  it("falls back to the branch's own commit when the base branch could not be read", () => {
    const pr = pull({ lastCommitAt: minutesAgo(90), mergeable: "CONFLICTING" });
    expect(needsFixSince(pr, null, NOW)).toBe(minutesAgo(90));
  });

  it("takes the newest signal, so a fresh rejection restarts the clock", () => {
    const pr = pull({
      lastCommitAt: minutesAgo(90),
      failedChecks: [{ name: "ci", completedAt: minutesAgo(85) }],
      gateVerdict: "CHANGES_REQUESTED",
      gateVerdictAt: minutesAgo(2),
    });
    expect(needsFixSince(pr, minutesAgo(200), NOW)).toBe(minutesAgo(2));
  });

  it("ignores a rejection older than the code, which is already answered", () => {
    const pr = pull({
      lastCommitAt: minutesAgo(40),
      failedChecks: [{ name: "ci", completedAt: minutesAgo(35) }],
      gateVerdict: "CHANGES_REQUESTED",
      gateVerdictAt: minutesAgo(80),
    });
    expect(needsFixSince(pr, minutesAgo(200), NOW)).toBe(minutesAgo(35));
  });
});

describe("the twenty minute backup wait", () => {
  it("waits twenty minutes, inclusive of the boundary", () => {
    expect(BACKUP_DELAY_MINUTES).toBe(20);
    expect(waitedLongEnough(minutesAgo(19), NOW)).toBe(false);
    expect(waitedLongEnough(minutesAgo(20), NOW)).toBe(true);
    expect(waitedLongEnough(minutesAgo(21), NOW)).toBe(true);
  });

  it("is not fooled by a few seconds short of the boundary", () => {
    const since = new Date(NOW.getTime() - (20 * 60_000 - 1)).toISOString();
    expect(waitedLongEnough(since, NOW)).toBe(false);
  });

  it("reports whole minutes waited", () => {
    expect(minutesWaited(minutesAgo(23), NOW)).toBe(23);
  });

  it("does not fix a pull request that has only just gone red", () => {
    const decision = decideFix(
      candidate({
        pullRequest: {
          failedChecks: [{ name: "ci", completedAt: minutesAgo(4) }],
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain("4 minute(s)");
    expect(decision.why).toContain("20");
  });

  it("fixes the same pull request once the wait is up", () => {
    const decision = decideFix(
      candidate({
        pullRequest: {
          failedChecks: [{ name: "ci", completedAt: minutesAgo(21) }],
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("fix");
    expect(decision.since).toBe(minutesAgo(21));
  });

  it("waits on the newest complaint rather than the oldest", () => {
    const decision = decideFix(
      candidate({
        pullRequest: {
          lastCommitAt: minutesAgo(200),
          failedChecks: [{ name: "ci", completedAt: minutesAgo(180) }],
          gateVerdict: "CHANGES_REQUESTED",
          gateVerdictAt: minutesAgo(3),
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain("3 minute(s)");
  });
});

describe("the status:running skip", () => {
  it("leaves a Ticket a Run already holds alone, however long it has been broken", () => {
    const decision = decideFix(
      candidate({
        labels: [STATUS.running, "lane:claude"],
        pullRequest: {
          failedChecks: [{ name: "ci", completedAt: minutesAgo(600) }],
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain(STATUS.running);
  });

  it("outranks the attempt cap, so a live Run is never turned into needs-human", () => {
    const decision = decideFix(
      candidate({
        labels: [STATUS.running],
        comments: Array.from({ length: MAX_FIX_ATTEMPTS }, () => ({
          body: `${FIX_MARKER}\nSending a Run back`,
        })),
        pullRequest: {
          failedChecks: [{ name: "ci", completedAt: minutesAgo(600) }],
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain(STATUS.running);
  });

  it("leaves a Ticket already with a human alone", () => {
    const decision = decideFix(
      candidate({
        labels: [STATUS.needsHuman],
        pullRequest: {
          failedChecks: [{ name: "ci", completedAt: minutesAgo(600) }],
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain(STATUS.needsHuman);
  });

  it("does take a Ticket at status:review, which is where a fixable one sits", () => {
    expect(
      decideFix(
        candidate({
          labels: [STATUS.review],
          pullRequest: {
            failedChecks: [{ name: "ci", completedAt: minutesAgo(600) }],
          },
        }),
        NOW,
      ).action,
    ).toBe("fix");
  });

  it("reads the status off the labels and ignores the rest", () => {
    expect(statusOf(["lane:claude", STATUS.running, "complexity:high"])).toBe(
      STATUS.running,
    );
    expect(statusOf(["lane:claude"])).toBeNull();
  });
});

describe("the shared attempt cap", () => {
  const marker = (text: string) => ({ body: `${FIX_MARKER}\n${text}` });

  it("counts the marker comments whichever host wrote them", () => {
    expect(
      countFixAttempts([
        marker("Sending a Run back to pull request #12: checks are red (ci)."),
        { body: "<!-- foreman:run-failed -->\nRun timed out" },
        marker("cloud backup"),
        { body: "A human talking" },
      ]),
    ).toBe(2);
  });

  it("is three, as foreman.config.json has it", () => {
    expect(MAX_FIX_ATTEMPTS).toBe(3);
  });

  it("fixes on the third attempt and asks for a human on the fourth", () => {
    const broken = {
      failedChecks: [{ name: "ci", completedAt: minutesAgo(30) }],
    };

    const twice = decideFix(
      candidate({
        pullRequest: broken,
        comments: [marker("one"), marker("two")],
      }),
      NOW,
    );
    expect(twice.action).toBe("fix");
    expect(twice.attempts).toBe(2);

    const thrice = decideFix(
      candidate({
        pullRequest: broken,
        comments: [marker("one"), marker("two"), marker("three")],
      }),
      NOW,
    );
    expect(thrice.action).toBe("needs-human");
    expect(thrice.attempts).toBe(3);
    expect(thrice.why).toContain("3 fix Run(s)");
  });

  it("counts a laptop attempt and a cloud attempt as two of the same three", () => {
    const decision = decideFix(
      candidate({
        pullRequest: {
          failedChecks: [{ name: "ci", completedAt: minutesAgo(30) }],
        },
        comments: [
          marker(
            "Sending a Run back to pull request #12: checks are red (ci).",
          ),
          marker(
            "Sending a Run back to pull request #12: checks are red (ci).\n\n" +
              "_This is the cloud backup_",
          ),
          marker(
            "Sending a Run back to pull request #12: the review Gate asked for changes.",
          ),
        ],
      }),
      NOW,
    );
    expect(decision.action).toBe("needs-human");
  });
});

describe("decideFix, on the pull requests it has no business with", () => {
  it("skips a pull request that closes no Ticket", () => {
    const decision = decideFix(
      {
        pullRequest: pull({
          issue: null,
          failedChecks: [{ name: "ci", completedAt: minutesAgo(90) }],
        }),
        ticket: null,
        baseLastCommitAt: minutesAgo(200),
      },
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toBe("closes no Ticket");
  });

  it("skips a pull request whose Ticket is not open", () => {
    const decision = decideFix(
      {
        pullRequest: pull({
          failedChecks: [{ name: "ci", completedAt: minutesAgo(90) }],
        }),
        ticket: null,
        baseLastCommitAt: minutesAgo(200),
      },
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toContain("not an open Ticket");
  });

  it("skips a pull request that is merely waiting on its Gate", () => {
    const decision = decideFix(
      candidate({
        pullRequest: {
          failedChecks: [{ name: GATE_CHECK, completedAt: minutesAgo(600) }],
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toBe("is waiting, not broken");
  });

  it("skips one that is ready to merge", () => {
    const committedAt = minutesAgo(90);
    const decision = decideFix(
      candidate({
        pullRequest: {
          lastCommitAt: committedAt,
          gateVerdict: "APPROVED",
          gateVerdictAt: committedAt,
        },
      }),
      NOW,
    );
    expect(decision.action).toBe("skip");
    expect(decision.why).toBe("is ready-to-merge, not broken");
  });

  it("fixes a conflicting pull request that has conflicted for long enough", () => {
    expect(
      decideFix(
        candidate({
          pullRequest: {
            mergeable: "CONFLICTING",
            lastCommitAt: minutesAgo(90),
          },
          baseLastCommitAt: minutesAgo(45),
        }),
        NOW,
      ).action,
    ).toBe("fix");
  });

  it("waits on a conflict whose base commit landed a moment ago", () => {
    expect(
      decideFix(
        candidate({
          pullRequest: {
            mergeable: "CONFLICTING",
            lastCommitAt: minutesAgo(90),
          },
          baseLastCommitAt: minutesAgo(1),
        }),
        NOW,
      ).action,
    ).toBe("skip");
  });
});

describe("orderCandidates", () => {
  it("takes the lowest numbered pull request first and drops Ticketless ones", () => {
    const ordered = orderCandidates([
      pull({ number: 30, issue: 9 }),
      pull({ number: 11, issue: null }),
      pull({ number: 20, issue: 4 }),
    ]);
    expect(ordered.map((pr) => pr.number)).toEqual([20, 30]);
  });
});

describe("claimComment", () => {
  it("carries the marker and Foreman's own sentence for a red check", () => {
    const body = claimComment(
      pull({
        failedChecks: [
          { name: "ci", completedAt: minutesAgo(30) },
          { name: "perf", completedAt: minutesAgo(30) },
        ],
      }),
    );
    expect(body).toBe(
      `${FIX_MARKER}\nSending a Run back to pull request #12: checks are red (ci, perf).`,
    );
  });

  it("says so when the branch no longer merges", () => {
    expect(claimComment(pull({ mergeable: "CONFLICTING" }))).toBe(
      `${FIX_MARKER}\nSending a Run back to pull request #12: it no longer merges into the base branch.`,
    );
  });

  it("says so when the Gate asked for changes", () => {
    const body = claimComment(
      pull({ gateVerdict: "CHANGES_REQUESTED", gateVerdictAt: minutesAgo(10) }),
    );
    expect(body).toBe(
      `${FIX_MARKER}\nSending a Run back to pull request #12: the review Gate asked for changes.`,
    );
  });

  it("names the code's red checks and never the Gate's own", () => {
    const body = claimComment(
      pull({
        failedChecks: [
          { name: GATE_CHECK, completedAt: minutesAgo(30) },
          { name: "ci", completedAt: minutesAgo(30) },
        ],
      }),
    );
    expect(body).toBe(
      `${FIX_MARKER}\nSending a Run back to pull request #12: checks are red (ci).`,
    );
  });

  it("reads a red Gate check beside a rejection as the rejection it is", () => {
    const body = claimComment(
      pull({
        failedChecks: [{ name: GATE_CHECK, completedAt: minutesAgo(30) }],
        gateVerdict: "CHANGES_REQUESTED",
        gateVerdictAt: minutesAgo(10),
      }),
    );
    expect(body).toBe(
      `${FIX_MARKER}\nSending a Run back to pull request #12: the review Gate asked for changes.`,
    );
  });

  it("adds the run URL as a note, leaving Foreman's sentence untouched", () => {
    const body = claimComment(
      pull({ mergeable: "CONFLICTING" }),
      "https://github.com/fieldjw96/rolodeck-ai/actions/runs/1",
    );
    expect(body.split("\n")[1]).toBe(
      "Sending a Run back to pull request #12: it no longer merges into the base branch.",
    );
    expect(body).toContain("cloud backup");
    expect(body).toContain("/actions/runs/1");
  });
});

describe("buildFixPrompt", () => {
  const context = {
    repo: "fieldjw96/rolodeck-ai",
    pullRequest: pull({
      mergeable: "CONFLICTING" as const,
      failedChecks: [
        { name: "ci", completedAt: minutesAgo(30) },
        { name: "perf", completedAt: minutesAgo(30) },
      ],
    }),
    issue: 7,
    findings: "lib/deck/order.ts:40 ranks Passed cards",
    checkLog: "Error: expected 3, got 4",
  };

  it("names the pull request, the branch and the Ticket", () => {
    const prompt = buildFixPrompt(context);
    expect(prompt).toContain(
      "Pull request #12 in fieldjw96/rolodeck-ai needs fixing",
    );
    expect(prompt).toContain('"ticket/7"');
    expect(prompt).toContain("closes issue #7");
  });

  it("carries the conflict, the failing checks, the log tail and the findings", () => {
    const prompt = buildFixPrompt(context);
    expect(prompt).toContain('no longer merges into "main"');
    expect(prompt).toContain("git merge origin/main");
    expect(prompt).toContain("These required checks are red: ci, perf.");
    expect(prompt).toContain("Error: expected 3, got 4");
    expect(prompt).toContain("lib/deck/order.ts:40 ranks Passed cards");
  });

  it("leaves out the parts there is nothing to say about", () => {
    const prompt = buildFixPrompt({
      ...context,
      pullRequest: pull(),
      checkLog: "",
      findings: "",
    });
    expect(prompt).not.toContain("no longer merges");
    expect(prompt).not.toContain("required checks are red");
    expect(prompt).not.toContain("The review Gate asked for changes:");
  });

  it("names the code's red checks and never the Gate's own, which no Run can clear", () => {
    const prompt = buildFixPrompt({
      ...context,
      pullRequest: pull({
        failedChecks: [
          { name: GATE_CHECK, completedAt: minutesAgo(30) },
          { name: "ci", completedAt: minutesAgo(30) },
        ],
      }),
    });
    // Named alone, so the brief's one sentence about checks does not carry the Gate's.
    expect(prompt).toContain("These required checks are red: ci.");
  });

  it("says nothing about checks when the Gate's own is the only red one", () => {
    const prompt = buildFixPrompt({
      ...context,
      pullRequest: pull({
        failedChecks: [{ name: GATE_CHECK, completedAt: minutesAgo(30) }],
      }),
    });
    expect(prompt).not.toContain("required checks are red");
    // And so nothing of the log that was read for it, either.
    expect(prompt).not.toContain("Error: expected 3, got 4");
    expect(prompt).toContain("The review Gate asked for changes:");
  });

  it("tells the Run to push to this branch, request a review, and open no second pull request", () => {
    const prompt = buildFixPrompt(context);
    expect(prompt).toContain("Do not open a second pull request");
    expect(prompt).toContain('--body "/review"');
    expect(prompt).toContain(
      "Pushing to the branch is what marks this Run as finished",
    );
  });

  it("drops Foreman's Windows-only quoting warning, which does not apply on a runner", () => {
    expect(buildFixPrompt(context)).not.toContain("MSYS_NO_PATHCONV");
  });
});

describe("settleOutcome", () => {
  const before = "a".repeat(40);

  it("leaves the Ticket at status:review when the fix pushed a commit", () => {
    const outcome = settleOutcome({
      headBefore: before,
      headAfter: "b".repeat(40),
      conclusion: "success",
    });
    expect(outcome).toEqual({
      status: STATUS.review,
      newCommit: true,
      why: "the fix pushed bbbbbbb",
    });
  });

  it("leaves it at status:review when the fix Run failed, as Foreman does", () => {
    const expected = {
      success: "the fix Run finished without pushing anything",
      failure: "the fix Run failed without pushing anything",
      cancelled: "the fix Run was cancelled without pushing anything",
      skipped: "no fix Run started",
    } as const;

    for (const conclusion of Object.keys(
      expected,
    ) as (keyof typeof expected)[]) {
      const outcome = settleOutcome({
        headBefore: before,
        headAfter: before,
        conclusion,
      });
      expect(outcome.status).toBe(STATUS.review);
      expect(outcome.newCommit).toBe(false);
      expect(outcome.why).toBe(expected[conclusion]);
    }
  });

  it("never leaves it at status:running, whatever happened", () => {
    const outcomes = (
      ["success", "failure", "cancelled", "skipped"] as const
    ).map(
      (conclusion) =>
        settleOutcome({ headBefore: before, headAfter: null, conclusion })
          .status,
    );
    expect(outcomes.every((status) => status === STATUS.review)).toBe(true);
  });
});

describe("needsReviewRequest", () => {
  it("is true when nothing has asked since the fix started", () => {
    expect(
      needsReviewRequest(
        [{ body: "/review", createdAt: minutesAgo(90) }],
        minutesAgo(30),
      ),
    ).toBe(true);
  });

  it("is false once a /review comment has landed since", () => {
    expect(
      needsReviewRequest(
        [{ body: "/review", createdAt: minutesAgo(5) }],
        minutesAgo(30),
      ),
    ).toBe(false);
  });

  it("ignores prose that merely mentions /review, as the review workflow does", () => {
    expect(
      needsReviewRequest(
        [{ body: "fixed, please /review", createdAt: minutesAgo(5) }],
        minutesAgo(30),
      ),
    ).toBe(true);
  });
});

describe("toPullRequest", () => {
  const row = {
    number: 12,
    headRefName: "ticket/7",
    headRefOid: "c".repeat(40),
    baseRefName: "main",
    body: "Closes #7",
    commits: [
      { committedDate: minutesAgo(200) },
      { committedDate: minutesAgo(90) },
    ],
    reviews: [
      {
        author: { login: "github-actions" },
        state: "CHANGES_REQUESTED",
        submittedAt: minutesAgo(30),
      },
    ],
    statusCheckRollup: [
      { name: "ci", conclusion: "FAILURE", completedAt: minutesAgo(40) },
      { name: "build", conclusion: "SUCCESS", completedAt: minutesAgo(40) },
      { context: "vercel", state: "FAILURE" },
      { name: GATE_CHECK, status: "IN_PROGRESS" },
    ],
    mergeable: "MERGEABLE",
  };

  it("reduces a gh row to the facts a decision needs", () => {
    const pr = toPullRequest(pullRequestRowSchema.parse(row));
    expect(pr).toEqual({
      number: 12,
      branch: "ticket/7",
      baseBranch: "main",
      headSha: "c".repeat(40),
      issue: 7,
      lastCommitAt: minutesAgo(90),
      gateVerdict: "CHANGES_REQUESTED",
      gateVerdictAt: minutesAgo(30),
      failedChecks: [
        { name: "ci", completedAt: minutesAgo(40) },
        { name: "vercel", completedAt: null },
      ],
      mergeable: "MERGEABLE",
    });
  });

  it("reads anything but MERGEABLE or CONFLICTING as UNKNOWN", () => {
    const pr = toPullRequest(
      pullRequestRowSchema.parse({
        ...row,
        mergeable: "UNKNOWN",
        commits: null,
      }),
    );
    expect(pr.mergeable).toBe("UNKNOWN");
    expect(pr.lastCommitAt).toBe(new Date(0).toISOString());
  });

  // The case the backup exists for: a job that hangs is stopped rather than failed, so it
  // concludes CANCELLED (timeout-minutes, or a hand) or TIMED_OUT (GitHub's own limit), and
  // neither is FAILURE. Reading only FAILURE made the overnight red pull request the one this
  // path could not see.
  it.each(["FAILURE", "TIMED_OUT", "CANCELLED"])(
    "reads a %s check as red, as claude-review.yml does",
    (conclusion) => {
      const pr = toPullRequest(
        pullRequestRowSchema.parse({
          ...row,
          reviews: [],
          statusCheckRollup: [
            { name: "ci", conclusion, completedAt: minutesAgo(40) },
          ],
        }),
      );
      expect(pr.failedChecks).toEqual([
        { name: "ci", completedAt: minutesAgo(40) },
      ]);
      // And red by a name that is not the Gate's is a fix, not a wait.
      expect(classifyPullRequest(pr, NOW)).toBe("needs-fix");
      expect(needsFixSince(pr, minutesAgo(120), NOW)).toBe(minutesAgo(40));
    },
  );

  it.each(["SUCCESS", "NEUTRAL", "SKIPPED", "ACTION_REQUIRED", ""])(
    "leaves a %s check out of the failures",
    (conclusion) => {
      const pr = toPullRequest(
        pullRequestRowSchema.parse({
          ...row,
          statusCheckRollup: [
            { name: "ci", conclusion, completedAt: minutesAgo(40) },
          ],
        }),
      );
      expect(pr.failedChecks).toEqual([]);
    },
  );

  // A status context's vocabulary belongs to whoever posted it, so it is read by exclusion:
  // SUCCESS, PENDING and EXPECTED are not complaints and everything else is, ERROR included.
  it.each([
    ["ERROR", true],
    ["FAILURE", true],
    ["SUCCESS", false],
    ["PENDING", false],
    ["EXPECTED", false],
  ] as const)("reads a %s status context as red: %s", (state, red) => {
    const pr = toPullRequest(
      pullRequestRowSchema.parse({
        ...row,
        statusCheckRollup: [{ context: "vercel", state }],
      }),
    );
    expect(pr.failedChecks).toEqual(
      red ? [{ name: "vercel", completedAt: null }] : [],
    );
  });

  // A timed-out or cancelled Gate check is still only the Gate's check, and the remedy for it
  // is another review rather than a Run sent at code nobody has found fault with.
  it("still treats the Gate's own check as a wait however it went red", () => {
    const pr = toPullRequest(
      pullRequestRowSchema.parse({
        ...row,
        reviews: [],
        statusCheckRollup: [
          {
            name: GATE_CHECK,
            conclusion: "TIMED_OUT",
            completedAt: minutesAgo(5),
          },
        ],
      }),
    );
    expect(pr.failedChecks).toEqual([
      { name: GATE_CHECK, completedAt: minutesAgo(5) },
    ]);
    expect(classifyPullRequest(pr, NOW)).toBe("waiting");
  });

  it("fails loudly when GitHub stops sending a field it is read on", () => {
    const withoutHead: Record<string, unknown> = { ...row };
    delete withoutHead.headRefOid;
    expect(() => pullRequestRowSchema.parse(withoutHead)).toThrow(/headRefOid/);
  });
});
