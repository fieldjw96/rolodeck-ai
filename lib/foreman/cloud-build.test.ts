import { describe, expect, it } from "vitest";

import { pickAndClaim, settle, type Host } from "./cloud-build";
import { ALLOWED_TOOLS, FAILURE_MARKER } from "./config";
import type { LabelEvent, Ticket } from "./decide";
import { ALL_STATUSES, STATUS, type Status } from "./labels";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const REPO = "fieldjw96/rolodeck-ai";

const minutesAgo = (minutes: number): Date =>
  new Date(NOW.getTime() - minutes * 60_000);

function ticket(overrides: Partial<Ticket> & { number: number }): Ticket {
  return {
    title: `Ticket ${overrides.number}`,
    repo: REPO,
    labels: ["lane:claude", STATUS.ready],
    blockedBy: [],
    ...overrides,
  };
}

const readyFor = (minutes: number): LabelEvent[] => [
  {
    event: "labeled",
    label: { name: "lane:claude" },
    createdAt: minutesAgo(minutes),
  },
  {
    event: "labeled",
    label: { name: STATUS.ready },
    createdAt: minutesAgo(minutes),
  },
];

type Calls = {
  status: { issue: number; add: Status; remove: Status[] }[];
  comments: { issue: number; body: string }[];
  log: string[];
};

/**
 * A `Host` that answers from fixtures and records what was done to it. The point of the
 * injection: the order of the calls — the attempt count read before this Run's own failure
 * comment, the labels re-read after the claim — is the part of this that can go wrong silently.
 */
function fakeHost(
  fixtures: {
    tickets?: Ticket[];
    events?: Record<number, LabelEvent[]>;
    labelsAfterClaim?: Record<number, string[]>;
    branchTips?: Record<string, Date | null>;
    pullRequests?: Record<string, { number: number; updatedAt: Date }[]>;
    failedAttempts?: Record<number, number>;
    throwOnLabelsOf?: boolean;
  } = {},
): { host: Host; calls: Calls } {
  const calls: Calls = { status: [], comments: [], log: [] };
  const host: Host = {
    now: () => NOW,
    log: (message) => calls.log.push(message),
    listTickets: async () => fixtures.tickets ?? [],
    labelEvents: async (issue) => fixtures.events?.[issue] ?? [],
    labelsOf: async (issue) => {
      if (fixtures.throwOnLabelsOf === true) {
        throw new Error("gh issue view exploded");
      }
      return (
        fixtures.labelsAfterClaim?.[issue] ?? ["lane:claude", STATUS.running]
      );
    },
    branchTip: async (branch) => fixtures.branchTips?.[branch] ?? null,
    setStatus: async (issue, add, remove) => {
      calls.status.push({ issue, add, remove });
    },
    comment: async (issue, body) => {
      calls.comments.push({ issue, body });
    },
    countFailedAttempts: async (issue) => fixtures.failedAttempts?.[issue] ?? 0,
    openPullRequests: async (branch) => fixtures.pullRequests?.[branch] ?? [],
  };
  return { host, calls };
}

describe("picking and claiming a Ticket", () => {
  it("builds nothing when no Ticket is ready", async () => {
    const { host, calls } = fakeHost({
      tickets: [
        ticket({ number: 10, labels: ["lane:claude", STATUS.running] }),
      ],
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built).toBe(false);
    expect(picked.built === false && picked.why).toContain("no open Ticket");
    expect(calls.status).toEqual([]);
  });

  it("leaves a Ticket that has been status:ready for 19 minutes to the laptop", async () => {
    const { host, calls } = fakeHost({
      tickets: [ticket({ number: 10 })],
      events: { 10: readyFor(19) },
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built).toBe(false);
    expect(picked.built === false && picked.why).toContain("long enough");
    expect(calls.status).toEqual([]);
  });

  it("claims a Ticket that has been status:ready for 21 minutes", async () => {
    const { host, calls } = fakeHost({
      tickets: [
        ticket({
          number: 10,
          labels: ["lane:claude", STATUS.ready, "complexity:high"],
        }),
      ],
      events: { 10: readyFor(21) },
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built).toBe(true);
    if (!picked.built) return;
    expect(picked.ticket.number).toBe(10);
    expect(picked.branch).toBe("ticket/10");
    expect(picked.complexity).toBe("high");
    expect(picked.model).toBe("claude-opus-5");
    expect(picked.allowedTools).toBe(ALLOWED_TOOLS);
    expect(picked.allowedTools).not.toContain("PowerShell");
    expect(picked.startedAt).toEqual(NOW);

    // The same label transition the laptop makes: add status:running, clear every other status.
    expect(calls.status).toEqual([
      { issue: 10, add: STATUS.running, remove: ALL_STATUSES },
    ]);
  });

  it("writes the Ticket, the branch and the base branch into the prompt", async () => {
    const { host } = fakeHost({
      tickets: [ticket({ number: 10, title: "Backfill the event titles" })],
      events: { 10: readyFor(30) },
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built).toBe(true);
    if (!picked.built) return;
    expect(picked.prompt).toContain(
      `You are completing GitHub issue #10 in ${REPO}: "Backfill the event titles".`,
    );
    expect(picked.prompt).toContain('push to "ticket/10"');
    expect(picked.prompt).toContain(
      'Open a pull request against "main" with "Closes #10"',
    );
    // The two rules the Ticket asks to be kept.
    expect(picked.prompt).toContain("Do not edit the issue's labels");
    expect(picked.prompt).toContain("before you run anything");
  });

  it("takes the hardest Ticket old enough, skipping a harder one that is too new", async () => {
    const { host } = fakeHost({
      tickets: [
        ticket({
          number: 10,
          labels: ["lane:claude", STATUS.ready, "complexity:high"],
        }),
        ticket({
          number: 11,
          labels: ["lane:claude", STATUS.ready, "complexity:standard"],
        }),
        ticket({
          number: 12,
          labels: ["lane:claude", STATUS.ready, "complexity:low"],
        }),
      ],
      events: { 10: readyFor(3), 11: readyFor(45), 12: readyFor(600) },
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built && picked.ticket.number).toBe(11);
  });

  it("stops without building when the claim did not stick", async () => {
    const { host, calls } = fakeHost({
      tickets: [ticket({ number: 10 })],
      events: { 10: readyFor(21) },
      // The laptop got there first and has already moved the Ticket on.
      labelsAfterClaim: { 10: ["lane:claude", STATUS.review] },
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built).toBe(false);
    expect(picked.built === false && picked.why).toContain(
      "#10 was claimed but",
    );
    // Claimed once and then left exactly as found: the host that holds the label owns it now.
    expect(calls.status).toEqual([
      { issue: 10, add: STATUS.running, remove: ALL_STATUSES },
    ]);
  });

  it("stops without building when the laptop has already pushed the ticket branch", async () => {
    const { host } = fakeHost({
      tickets: [ticket({ number: 10 })],
      events: { 10: readyFor(21) },
      branchTips: { "ticket/10": minutesAgo(4) },
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built).toBe(false);
    expect(picked.built === false && picked.why).toContain(
      "another host has started it",
    );
  });

  it("builds anyway when the only ticket branch predates the Ticket becoming ready again", async () => {
    const { host } = fakeHost({
      tickets: [ticket({ number: 10 })],
      events: { 10: readyFor(21) },
      // Pushed by the attempt whose failure put the Ticket back to status:ready.
      branchTips: { "ticket/10": minutesAgo(25) },
    });
    const picked = await pickAndClaim(host, "main");

    expect(picked.built).toBe(true);
  });

  it("returns the Ticket to status:ready when the claim cannot be verified at all", async () => {
    const { host, calls } = fakeHost({
      tickets: [ticket({ number: 10 })],
      events: { 10: readyFor(21) },
      throwOnLabelsOf: true,
    });

    await expect(pickAndClaim(host, "main")).rejects.toThrow(
      "gh issue view exploded",
    );
    expect(calls.status).toEqual([
      { issue: 10, add: STATUS.running, remove: ALL_STATUSES },
      { issue: 10, add: STATUS.ready, remove: ALL_STATUSES },
    ]);
  });
});

describe("settling a Run", () => {
  const run = {
    issue: 10,
    branch: "ticket/10",
    startedAt: minutesAgo(40),
    jobStatus: "success",
    runUrl: "https://github.com/fieldjw96/rolodeck-ai/actions/runs/1",
  };

  it("moves a Ticket whose branch has a fresh pull request to status:review", async () => {
    const { host, calls } = fakeHost({
      pullRequests: {
        "ticket/10": [{ number: 501, updatedAt: minutesAgo(2) }],
      },
    });
    const settlement = await settle(host, run);

    expect(settlement).toEqual({
      outcome: "review",
      status: STATUS.review,
      pullRequest: 501,
      priorFailures: 0,
    });
    expect(calls.status).toEqual([
      { issue: 10, add: STATUS.review, remove: ALL_STATUSES },
    ]);
    expect(calls.comments).toEqual([]);
  });

  it("ignores a pull request that predates the Run and treats that as a failure", async () => {
    const { host, calls } = fakeHost({
      pullRequests: {
        "ticket/10": [{ number: 400, updatedAt: minutesAgo(600) }],
      },
    });
    const settlement = await settle(host, run);

    expect(settlement.outcome).toBe("retry");
    expect(settlement.pullRequest).toBeNull();
    expect(calls.comments).toHaveLength(1);
  });

  it("marks a first failure with the shared marker and puts the Ticket back to status:ready", async () => {
    const { host, calls } = fakeHost({ failedAttempts: { 10: 0 } });
    const settlement = await settle(host, run);

    expect(settlement).toEqual({
      outcome: "retry",
      status: STATUS.ready,
      pullRequest: null,
      priorFailures: 0,
    });
    expect(calls.comments[0]?.body).toContain(FAILURE_MARKER);
    expect(calls.comments[0]?.body).toContain(
      "ended without opening a pull request",
    );
    expect(calls.comments[0]?.body).toContain(run.runUrl);
    expect(calls.status).toEqual([
      { issue: 10, add: STATUS.ready, remove: ALL_STATUSES },
    ]);
  });

  it("gives a Ticket to a human once the attempts shared with the laptop run out", async () => {
    const { host, calls } = fakeHost({ failedAttempts: { 10: 1 } });
    const settlement = await settle(host, run);

    expect(settlement).toEqual({
      outcome: "needs-human",
      status: STATUS.needsHuman,
      pullRequest: null,
      priorFailures: 1,
    });
    expect(calls.status).toEqual([
      { issue: 10, add: STATUS.needsHuman, remove: ALL_STATUSES },
    ]);
  });

  it("counts the attempts before it adds its own marker, so a first failure is not a second", async () => {
    const order: string[] = [];
    const { host } = fakeHost({ failedAttempts: { 10: 0 } });
    const watched: Host = {
      ...host,
      countFailedAttempts: async (issue, marker) => {
        order.push("count");
        return host.countFailedAttempts(issue, marker);
      },
      comment: async (issue, body) => {
        order.push("comment");
        return host.comment(issue, body);
      },
      setStatus: async (issue, add, remove) => {
        order.push("setStatus");
        return host.setStatus(issue, add, remove);
      },
    };

    await settle(watched, run);
    expect(order).toEqual(["count", "comment", "setStatus"]);
  });

  it("says so when the job was cancelled or ran out of time", async () => {
    const { host, calls } = fakeHost();
    const settlement = await settle(host, { ...run, jobStatus: "cancelled" });

    expect(settlement.status).toBe(STATUS.ready);
    expect(calls.comments[0]?.body).toContain(
      "was cancelled or ran past its 50 minutes",
    );
  });
});
