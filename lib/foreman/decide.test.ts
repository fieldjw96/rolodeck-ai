import { describe, expect, it } from "vitest";

import {
  DEFAULT_COMPLEXITY,
  MAX_ATTEMPTS,
  MODELS,
  READY_FOR_MINUTES,
  RUN_TIMEOUT_MINUTES,
} from "./config";
import {
  ageMinutes,
  blockersOpen,
  chooseTickets,
  claimVerdict,
  modelFor,
  outcomeOf,
  pickFreshPullRequest,
  readyLongEnough,
  readySince,
  statusForOutcome,
  whyFailed,
  type LabelEvent,
  type Ticket,
} from "./decide";
import { ALL_STATUSES, STATUS, complexityOf, isEligible } from "./labels";

const NOW = new Date("2026-12-10T12:00:00.000Z");

const minutesAgo = (minutes: number): Date =>
  new Date(NOW.getTime() - minutes * 60_000);

function ticket(overrides: Partial<Ticket> & { number: number }): Ticket {
  return {
    title: `Ticket ${overrides.number}`,
    repo: "fieldjw96/rolodeck-ai",
    labels: ["lane:claude", STATUS.ready],
    blockedBy: [],
    ...overrides,
  };
}

function labelled(label: string, minutes: number): LabelEvent {
  return {
    event: "labeled",
    label: { name: label },
    createdAt: minutesAgo(minutes),
  };
}

describe("the constants mirrored from the laptop Foreman", () => {
  it("matches foreman.config.json's models, default complexity and attempt cap", () => {
    expect(MODELS).toEqual({
      high: "claude-opus-5",
      standard: "claude-sonnet-5",
      low: "claude-haiku-4-5-20251001",
    });
    expect(DEFAULT_COMPLEXITY).toBe("standard");
    expect(MAX_ATTEMPTS).toBe(2);
    expect(RUN_TIMEOUT_MINUTES).toBe(45);
  });

  it("waits four times the laptop's claim latency before treating a Ticket as unclaimed", () => {
    expect(READY_FOR_MINUTES).toBe(20);
  });

  it("knows every status label the laptop writes, so a claim clears all of them", () => {
    expect(ALL_STATUSES).toEqual([
      "status:draft",
      "status:ready",
      "status:running",
      "status:review",
      "status:needs-human",
    ]);
  });
});

describe("eligibility", () => {
  it("wants the lane and status:ready, and nothing else will do", () => {
    expect(isEligible(["lane:claude", STATUS.ready])).toBe(true);
    expect(isEligible([STATUS.ready])).toBe(false);
    expect(isEligible(["lane:claude", STATUS.draft])).toBe(false);
    expect(isEligible(["lane:claude", STATUS.running])).toBe(false);
    expect(isEligible(["lane:claude", STATUS.review])).toBe(false);
    expect(isEligible(["lane:claude", STATUS.needsHuman])).toBe(false);
    expect(isEligible(["lane:claude"])).toBe(false);
  });

  it("drops a Ticket with an open blocker", () => {
    expect(blockersOpen(ticket({ number: 1 }))).toBe(false);
    expect(blockersOpen(ticket({ number: 1, blockedBy: [2] }))).toBe(true);
    expect(chooseTickets([ticket({ number: 1, blockedBy: [2] })])).toEqual([]);
  });
});

describe("how long a Ticket has been status:ready", () => {
  it("reads the latest status:ready labelled event, not the first and not another label's", () => {
    const events = [
      labelled(STATUS.ready, 300),
      labelled("complexity:high", 10),
      {
        event: "unlabeled",
        label: { name: STATUS.ready },
        createdAt: minutesAgo(100),
      },
      labelled(STATUS.ready, 40),
      labelled("lane:claude", 5),
    ];
    expect(readySince(events)).toEqual(minutesAgo(40));
  });

  it("says nothing when no labelled event names status:ready", () => {
    expect(readySince([])).toBeNull();
    expect(readySince([labelled("complexity:low", 90)])).toBeNull();
  });

  // The backup rule, at the boundary the Ticket names.
  it("leaves a Ticket ready for 19 minutes to the laptop, and takes one ready for 21", () => {
    expect(readyLongEnough(minutesAgo(19), NOW)).toBe(false);
    expect(readyLongEnough(minutesAgo(21), NOW)).toBe(true);
  });

  it("takes one at exactly 20 minutes, and never one whose age is unknown", () => {
    expect(readyLongEnough(minutesAgo(READY_FOR_MINUTES), NOW)).toBe(true);
    expect(readyLongEnough(null, NOW)).toBe(false);
  });

  it("measures age in minutes", () => {
    expect(ageMinutes(minutesAgo(90), NOW)).toBe(90);
  });
});

describe("ordering, as chooseTickets in foreman's decide.ts orders", () => {
  it("puts the hardest first and breaks ties on the lowest issue number", () => {
    const tickets = [
      ticket({
        number: 40,
        labels: ["lane:claude", STATUS.ready, "complexity:low"],
      }),
      ticket({
        number: 12,
        labels: ["lane:claude", STATUS.ready, "complexity:high"],
      }),
      ticket({
        number: 7,
        labels: ["lane:claude", STATUS.ready, "complexity:low"],
      }),
      ticket({
        number: 30,
        labels: ["lane:claude", STATUS.ready, "complexity:high"],
      }),
      ticket({
        number: 21,
        labels: ["lane:claude", STATUS.ready, "complexity:standard"],
      }),
    ];
    expect(chooseTickets(tickets).map((t) => t.number)).toEqual([
      12, 30, 21, 7, 40,
    ]);
  });

  it("treats a Ticket with no complexity label as standard", () => {
    const tickets = [
      ticket({
        number: 2,
        labels: ["lane:claude", STATUS.ready, "complexity:low"],
      }),
      ticket({ number: 9, labels: ["lane:claude", STATUS.ready] }),
    ];
    expect(chooseTickets(tickets).map((t) => t.number)).toEqual([9, 2]);
    expect(complexityOf(["lane:claude", STATUS.ready])).toBe("standard");
  });

  it("filters before it sorts, so an ineligible Ticket never leads the queue", () => {
    const tickets = [
      ticket({
        number: 1,
        labels: ["lane:claude", STATUS.running, "complexity:high"],
      }),
      ticket({ number: 2, labels: [STATUS.ready, "complexity:high"] }),
      ticket({
        number: 3,
        labels: ["lane:claude", STATUS.ready, "complexity:low"],
      }),
    ];
    expect(chooseTickets(tickets).map((t) => t.number)).toEqual([3]);
  });

  it("picks the model from the complexity label", () => {
    expect(modelFor(["complexity:high"], MODELS)).toEqual({
      complexity: "high",
      model: "claude-opus-5",
    });
    expect(modelFor(["complexity:standard"], MODELS)).toEqual({
      complexity: "standard",
      model: "claude-sonnet-5",
    });
    expect(modelFor(["complexity:low"], MODELS)).toEqual({
      complexity: "low",
      model: "claude-haiku-4-5-20251001",
    });
    expect(modelFor([], MODELS)).toEqual({
      complexity: "standard",
      model: "claude-sonnet-5",
    });
  });
});

describe("the post-claim re-check", () => {
  it("holds the claim when status:running is still there and no branch exists", () => {
    expect(
      claimVerdict({
        labels: ["lane:claude", STATUS.running],
        branchTip: null,
        readySince: minutesAgo(30),
      }),
    ).toEqual({ held: true });
  });

  it("gives the claim up when the Ticket is no longer status:running", () => {
    const verdict = claimVerdict({
      labels: ["lane:claude", STATUS.review],
      branchTip: null,
      readySince: minutesAgo(30),
    });
    expect(verdict.held).toBe(false);
    expect(verdict.held === false && verdict.why).toContain("status:running");
  });

  it("gives the claim up when a ticket branch was pushed since the Ticket became ready", () => {
    const verdict = claimVerdict({
      labels: [STATUS.running],
      branchTip: minutesAgo(2),
      readySince: minutesAgo(30),
    });
    expect(verdict.held).toBe(false);
    expect(verdict.held === false && verdict.why).toContain("another host");
  });

  it("ignores the branch a failed attempt left, so its own retry is not refused", () => {
    // The sequence that would otherwise wedge a Ticket at status:running with nothing running:
    // an attempt pushes, fails, is settled back to status:ready, and waits its twenty minutes.
    expect(
      claimVerdict({
        labels: [STATUS.running],
        branchTip: minutesAgo(35),
        readySince: minutesAgo(30),
      }),
    ).toEqual({ held: true });
  });

  it("counts a branch pushed by a laptop Run still inside its own timeout", () => {
    expect(
      claimVerdict({
        labels: [STATUS.running],
        branchTip: minutesAgo(RUN_TIMEOUT_MINUTES - 1),
        readySince: minutesAgo(RUN_TIMEOUT_MINUTES + 10),
      }).held,
    ).toBe(false);
  });
});

describe("settling", () => {
  it("takes the newest open pull request touched since the Run began", () => {
    const rows = [
      { number: 500, updatedAt: minutesAgo(90) },
      { number: 501, updatedAt: minutesAgo(5) },
      { number: 499, updatedAt: minutesAgo(1) },
    ];
    expect(pickFreshPullRequest(rows, minutesAgo(30))).toBe(501);
  });

  it("ignores an open pull request left by an earlier attempt", () => {
    expect(
      pickFreshPullRequest(
        [{ number: 400, updatedAt: minutesAgo(600) }],
        minutesAgo(30),
      ),
    ).toBeNull();
  });

  it("finds nothing when the branch has no open pull request at all", () => {
    expect(pickFreshPullRequest([], minutesAgo(30))).toBeNull();
  });

  it("sends a Run that opened a pull request to status:review", () => {
    expect(outcomeOf(501, 0, MAX_ATTEMPTS)).toBe("review");
    expect(statusForOutcome("review")).toBe(STATUS.review);
  });

  it("retries a first failure and gives a second one to a human", () => {
    expect(outcomeOf(null, 0, MAX_ATTEMPTS)).toBe("retry");
    expect(statusForOutcome("retry")).toBe(STATUS.ready);
    expect(outcomeOf(null, 1, MAX_ATTEMPTS)).toBe("needs-human");
    expect(statusForOutcome("needs-human")).toBe(STATUS.needsHuman);
    // Attempts are shared across both hosts, so a laptop failure already on the Ticket counts.
    expect(outcomeOf(null, 2, MAX_ATTEMPTS)).toBe("needs-human");
  });

  it("says a cancelled or timed-out job was stopped, and anything else simply ended", () => {
    expect(whyFailed("cancelled", 50)).toContain("50 minutes");
    expect(whyFailed("failure", 50)).toBe(
      "ended without opening a pull request",
    );
    expect(whyFailed("success", 50)).toBe(
      "ended without opening a pull request",
    );
  });
});
