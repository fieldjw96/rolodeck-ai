import { describe, expect, it } from "vitest";

import { STATUS } from "./labels";
import {
  STALE_CLAIM_MARKER,
  STALE_CLAIM_MINUTES,
  staleClaimCommentBody,
  staleClaimVerdict,
  type StaleClaimInput,
} from "./stale-claim";

const NOW = new Date("2026-12-16T21:00:00.000Z");
const minutesAgo = (minutes: number): Date =>
  new Date(NOW.getTime() - minutes * 60_000);

function input(overrides: Partial<StaleClaimInput> = {}): StaleClaimInput {
  return {
    ticket: { number: 527, labels: ["lane:claude", STATUS.running] },
    claim: { actor: "fieldjw96", at: minutesAgo(60) },
    branchTipAt: null,
    newestCommentAt: null,
    openPullRequestOnBranch: false,
    openPullRequestClosesTicket: false,
    cloudBuildActivity: "clear",
    now: NOW,
    ...overrides,
  };
}

describe("staleClaimVerdict", () => {
  it("is stale: a laptop claim at exactly 60 minutes with nothing pushed", () => {
    const verdict = staleClaimVerdict(input());
    expect(verdict.stale).toBe(true);
  });

  it("is stale: a laptop claim with an old push, older than the claim itself", () => {
    const verdict = staleClaimVerdict(input({ branchTipAt: minutesAgo(90) }));
    expect(verdict.stale).toBe(true);
  });

  it("is stale: a push newer than the claim, but itself over 60 minutes old", () => {
    const verdict = staleClaimVerdict(
      input({
        claim: { actor: "fieldjw96", at: minutesAgo(120) },
        branchTipAt: minutesAgo(61),
      }),
    );
    expect(verdict.stale).toBe(true);
  });

  it("is not stale: a laptop claim under 60 minutes old (59 minutes)", () => {
    const verdict = staleClaimVerdict(
      input({ claim: { actor: "fieldjw96", at: minutesAgo(59) } }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is stale at exactly the 60-minute boundary", () => {
    const verdict = staleClaimVerdict(
      input({
        claim: { actor: "fieldjw96", at: minutesAgo(STALE_CLAIM_MINUTES) },
      }),
    );
    expect(verdict.stale).toBe(true);
  });

  it("is not stale: a branch pushed after the claim and less than 60 minutes ago", () => {
    const verdict = staleClaimVerdict(
      input({
        claim: { actor: "fieldjw96", at: minutesAgo(90) },
        branchTipAt: minutesAgo(10),
      }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: a comment newer than the claim and less than 60 minutes ago", () => {
    const verdict = staleClaimVerdict(
      input({
        claim: { actor: "fieldjw96", at: minutesAgo(90) },
        newestCommentAt: minutesAgo(5),
      }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: the claim is the cloud's", () => {
    const verdict = staleClaimVerdict(
      input({ claim: { actor: "github-actions[bot]", at: minutesAgo(90) } }),
    );
    expect(verdict.stale).toBe(false);
    expect(verdict.stale === false && verdict.reason).toContain(
      "not the laptop",
    );
  });

  it("is not stale: some other actor's claim", () => {
    const verdict = staleClaimVerdict(
      input({ claim: { actor: "someone-else", at: minutesAgo(90) } }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: an open pull request has the Ticket's branch as its head", () => {
    const verdict = staleClaimVerdict(input({ openPullRequestOnBranch: true }));
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: an open pull request closes the Ticket (a fix Run's own branch)", () => {
    const verdict = staleClaimVerdict(
      input({ openPullRequestClosesTicket: true }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: status:needs-human", () => {
    const verdict = staleClaimVerdict(
      input({
        ticket: {
          number: 527,
          labels: ["lane:claude", STATUS.running, STATUS.needsHuman],
        },
      }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: status:review", () => {
    const verdict = staleClaimVerdict(
      input({
        ticket: {
          number: 527,
          labels: ["lane:claude", STATUS.running, STATUS.review],
        },
      }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: status:draft", () => {
    const verdict = staleClaimVerdict(
      input({
        ticket: {
          number: 527,
          labels: ["lane:claude", STATUS.running, STATUS.draft],
        },
      }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: not status:running at all", () => {
    const verdict = staleClaimVerdict(
      input({ ticket: { number: 527, labels: ["lane:claude", STATUS.ready] } }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: no labeled status:running event to read a claim from", () => {
    const verdict = staleClaimVerdict(input({ claim: null }));
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: a Cloud Foreman - build run is building this very Ticket", () => {
    const verdict = staleClaimVerdict(
      input({ cloudBuildActivity: "building-this-ticket" }),
    );
    expect(verdict.stale).toBe(false);
  });

  it("is not stale: an active Cloud Foreman - build run whose Ticket cannot be confirmed", () => {
    const verdict = staleClaimVerdict(input({ cloudBuildActivity: "unknown" }));
    expect(verdict.stale).toBe(false);
  });
});

describe("staleClaimCommentBody", () => {
  it("carries the stale-claim marker, not the failure marker, and both clocks", () => {
    const body = staleClaimCommentBody({
      actor: "fieldjw96",
      at: new Date("2026-12-16T20:15:00.000Z"),
    });
    expect(body).toContain(STALE_CLAIM_MARKER);
    expect(body).not.toContain("foreman:run-failed");
    expect(body).toContain("12:15pm PT");
    expect(body).toContain("20:15 UTC");
    expect(body).toContain(`\`${STATUS.ready}\``);
  });
});
