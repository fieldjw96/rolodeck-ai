import { describe, expect, it } from "vitest";

import { STATUS, type Status } from "./labels";
import {
  recoverStaleClaims,
  type StaleClaimHost,
} from "./stale-claim-recovery";
import {
  STALE_CLAIM_MARKER,
  type ClaimEvent,
  type CloudBuildActivity,
} from "./stale-claim";

const NOW = new Date("2026-12-16T21:00:00.000Z");
const minutesAgo = (minutes: number): Date =>
  new Date(NOW.getTime() - minutes * 60_000);

type Calls = {
  status: { issue: number; add: Status; remove: Status[] }[];
  comments: { issue: number; body: string }[];
  log: string[];
};

function fakeHost(
  fixtures: {
    tickets?: { number: number; labels: string[] }[];
    claims?: Record<number, ClaimEvent | null>;
    comments?: Record<number, Date | null>;
    branchTips?: Record<string, Date | null>;
    prOnBranch?: Record<string, boolean>;
    prClosesTicket?: Record<number, boolean>;
    cloudActivity?: Record<number, CloudBuildActivity>;
    labelsAtWrite?: Record<number, string[]>;
  } = {},
): { host: StaleClaimHost; calls: Calls } {
  const calls: Calls = { status: [], comments: [], log: [] };
  const host: StaleClaimHost = {
    now: () => NOW,
    log: (message) => calls.log.push(message),
    listRunningTickets: async () => fixtures.tickets ?? [],
    claimEvent: async (issue) => fixtures.claims?.[issue] ?? null,
    newestCommentAt: async (issue) => fixtures.comments?.[issue] ?? null,
    branchTip: async (branch) => fixtures.branchTips?.[branch] ?? null,
    openPullRequestOnBranch: async (branch) =>
      fixtures.prOnBranch?.[branch] ?? false,
    openPullRequestClosesTicket: async (issue) =>
      fixtures.prClosesTicket?.[issue] ?? false,
    cloudBuildActivity: async (issue) =>
      fixtures.cloudActivity?.[issue] ?? "clear",
    labelsOf: async (issue) =>
      fixtures.labelsAtWrite?.[issue] ?? ["lane:claude", STATUS.running],
    setStatus: async (issue, add, remove) => {
      calls.status.push({ issue, add, remove });
    },
    comment: async (issue, body) => {
      calls.comments.push({ issue, body });
    },
  };
  return { host, calls };
}

describe("recoverStaleClaims", () => {
  it("returns a stale Ticket to status:ready, commenting first", async () => {
    const { host, calls } = fakeHost({
      tickets: [{ number: 527, labels: ["lane:claude", STATUS.running] }],
      claims: { 527: { actor: "fieldjw96", at: minutesAgo(90) } },
    });

    const outcomes = await recoverStaleClaims(host, { dryRun: false });

    expect(outcomes).toEqual([
      expect.objectContaining({ number: 527, decision: "returned" }),
    ]);
    expect(calls.comments).toHaveLength(1);
    expect(calls.comments[0]!.body).toContain(STALE_CLAIM_MARKER);
    expect(calls.status).toEqual([
      {
        issue: 527,
        add: STATUS.ready,
        remove: expect.arrayContaining([STATUS.running]),
      },
    ]);
    // Comment before the label change.
    expect(calls.log.join("\n")).toContain("returning to status:ready");
  });

  it("changes nothing in dry_run, but still reports what it would do", async () => {
    const { host, calls } = fakeHost({
      tickets: [{ number: 527, labels: ["lane:claude", STATUS.running] }],
      claims: { 527: { actor: "fieldjw96", at: minutesAgo(90) } },
    });

    const outcomes = await recoverStaleClaims(host, { dryRun: true });

    expect(outcomes).toEqual([
      expect.objectContaining({ number: 527, decision: "would-return" }),
    ]);
    expect(calls.comments).toHaveLength(0);
    expect(calls.status).toHaveLength(0);
  });

  it("writes nothing when the labels changed since the decision", async () => {
    const { host, calls } = fakeHost({
      tickets: [{ number: 527, labels: ["lane:claude", STATUS.running] }],
      claims: { 527: { actor: "fieldjw96", at: minutesAgo(90) } },
      labelsAtWrite: { 527: ["lane:claude", STATUS.review] },
    });

    const outcomes = await recoverStaleClaims(host, { dryRun: false });

    expect(outcomes).toEqual([
      expect.objectContaining({ number: 527, decision: "left-alone" }),
    ]);
    expect(outcomes[0]!.reason).toContain("labels changed since the decision");
    expect(calls.comments).toHaveLength(0);
    expect(calls.status).toHaveLength(0);
  });

  it("writes nothing when a blocking label appears without removing status:running", async () => {
    const { host, calls } = fakeHost({
      tickets: [{ number: 527, labels: ["lane:claude", STATUS.running] }],
      claims: { 527: { actor: "fieldjw96", at: minutesAgo(90) } },
      // Still `status:running`, but `status:needs-human` landed in the re-read window.
      labelsAtWrite: {
        527: ["lane:claude", STATUS.running, STATUS.needsHuman],
      },
    });

    const outcomes = await recoverStaleClaims(host, { dryRun: false });

    expect(outcomes).toEqual([
      expect.objectContaining({ number: 527, decision: "left-alone" }),
    ]);
    expect(outcomes[0]!.reason).toContain("labels changed since the decision");
    expect(calls.comments).toHaveLength(0);
    expect(calls.status).toHaveLength(0);
  });

  it("leaves a Ticket under the threshold alone, and reports every Ticket it looked at", async () => {
    const { host, calls } = fakeHost({
      tickets: [
        { number: 527, labels: ["lane:claude", STATUS.running] },
        { number: 528, labels: ["lane:claude", STATUS.running] },
      ],
      claims: {
        527: { actor: "fieldjw96", at: minutesAgo(90) },
        528: { actor: "fieldjw96", at: minutesAgo(5) },
      },
    });

    const outcomes = await recoverStaleClaims(host, { dryRun: false });

    expect(outcomes).toHaveLength(2);
    expect(outcomes.find((o) => o.number === 527)?.decision).toBe("returned");
    expect(outcomes.find((o) => o.number === 528)?.decision).toBe("left-alone");
    expect(calls.status).toHaveLength(1);
    expect(calls.status[0]!.issue).toBe(527);
  });

  it("can return a Ticket a second time after it is reclaimed and abandoned again", async () => {
    const { host: firstHost } = fakeHost({
      tickets: [{ number: 527, labels: ["lane:claude", STATUS.running] }],
      claims: { 527: { actor: "fieldjw96", at: minutesAgo(90) } },
    });
    const firstPass = await recoverStaleClaims(firstHost, { dryRun: false });
    expect(firstPass[0]!.decision).toBe("returned");

    // A later pass, after the laptop claimed and abandoned it again.
    const { host: secondHost, calls: secondCalls } = fakeHost({
      tickets: [{ number: 527, labels: ["lane:claude", STATUS.running] }],
      claims: { 527: { actor: "fieldjw96", at: minutesAgo(70) } },
    });
    const secondPass = await recoverStaleClaims(secondHost, { dryRun: false });

    expect(secondPass[0]!.decision).toBe("returned");
    expect(secondCalls.comments).toHaveLength(1);
  });
});
