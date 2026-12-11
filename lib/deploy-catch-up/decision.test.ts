// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  decideCatchUp,
  TIP_GRACE_MS,
  type CatchUpInput,
  type DeployRun,
} from "./decision";

/**
 * Ticket #515: the catch-up rule, offline against fixed inputs.
 *
 * The rule can start a production deploy, so both halves of it are worth pinning: the grace, and
 * that a run of any event, status or conclusion counts. The second is the one most likely to be
 * loosened by mistake — a reading that counted only successes would redeploy a commit whose
 * deploy a person had already deliberately failed or cancelled.
 */

const TIP = "a".repeat(40);
const NOW = new Date("2026-12-11T12:00:00Z");

/** A tip committed `ageMs` before `NOW`, with whatever runs the case is about. */
function input(ageMs: number, runsForTip: DeployRun[] = []): CatchUpInput {
  return {
    tipSha: TIP,
    tipCommittedAt: new Date(NOW.getTime() - ageMs),
    runsForTip,
    now: NOW,
  };
}

/** A run of `deploy.yml` for the tip, in the state the case is about. */
function run(
  status: string | null,
  conclusion: string | null,
  event = "push",
): DeployRun {
  return { headSha: TIP, status, conclusion, event };
}

const ELEVEN_MINUTES = 11 * 60 * 1000;
const THREE_MINUTES = 3 * 60 * 1000;

describe("decideCatchUp", () => {
  it("dispatches when the tip has no run and is eleven minutes old", () => {
    const decision = decideCatchUp(input(ELEVEN_MINUTES));

    expect(decision.dispatch).toBe(true);
    expect(decision.verdict).toBe("no-run-for-the-tip");
    expect(decision.reason).toContain(TIP);
  });

  it("does not dispatch for a tip three minutes old, run or no run", () => {
    const decision = decideCatchUp(input(THREE_MINUTES));

    expect(decision.dispatch).toBe(false);
    expect(decision.verdict).toBe("tip-too-new");
    // The reason has to say it is a grace and not a verdict, or the next reader reads a
    // never-deployed commit into a log line that only means "ask again in a minute".
    expect(decision.reason).toContain("grace");
  });

  it("holds the grace at exactly ten minutes, and dispatches one millisecond past it", () => {
    expect(decideCatchUp(input(TIP_GRACE_MS)).dispatch).toBe(false);
    expect(decideCatchUp(input(TIP_GRACE_MS + 1)).dispatch).toBe(true);
  });

  for (const [name, finished] of [
    ["succeeded", run("completed", "success")],
    ["failed", run("completed", "failure")],
    ["cancelled", run("completed", "cancelled")],
    ["queued", run("queued", null)],
    ["in-progress", run("in_progress", null)],
    ["timed out", run("completed", "timed_out")],
  ] as const) {
    it(`does not dispatch when the tip already has a ${name} run`, () => {
      const decision = decideCatchUp(input(ELEVEN_MINUTES, [finished]));

      expect(decision.dispatch).toBe(false);
      expect(decision.verdict).toBe("already-has-a-run");
    });
  }

  it("counts a run started by any event, including an earlier catch-up dispatch", () => {
    // Otherwise a dispatched run that is still queued would be dispatched again every 15
    // minutes until it finished, queueing redundant deploys behind each other.
    const decision = decideCatchUp(
      input(ELEVEN_MINUTES, [run("queued", null, "workflow_dispatch")]),
    );

    expect(decision.dispatch).toBe(false);
  });

  it("matches the head SHA case-insensitively", () => {
    const decision = decideCatchUp({
      ...input(ELEVEN_MINUTES, [
        { ...run("completed", "success"), headSha: TIP.toUpperCase() },
      ]),
    });

    expect(decision.dispatch).toBe(false);
  });

  it("ignores a listed run belonging to some other commit, and says so", () => {
    // The query is filtered by head_sha, so this should not happen. If it ever does, a run for
    // another commit must not be read as this commit's: that would be a deploy silently never
    // happening, which is the whole failure this exists to end.
    const decision = decideCatchUp(
      input(ELEVEN_MINUTES, [
        { ...run("completed", "success"), headSha: "b".repeat(40) },
      ]),
    );

    expect(decision.dispatch).toBe(true);
    expect(decision.reason).toContain("ignored");
  });

  it("reports the tip's age, so a log says how stale the decision thought it was", () => {
    expect(decideCatchUp(input(ELEVEN_MINUTES)).tipAgeMs).toBe(ELEVEN_MINUTES);
  });
});
