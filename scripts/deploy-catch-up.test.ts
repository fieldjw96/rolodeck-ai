// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TIP_GRACE_MS } from "../lib/deploy-catch-up/decision";
import {
  catchUp,
  DEPLOY_REF,
  DEPLOY_WORKFLOW_FILE,
  fetchDeployRuns,
  fetchMainTip,
  type Environment,
} from "./deploy-catch-up";

/**
 * Ticket #515: what this edge does with GitHub's shape, and — the part that matters most — what
 * it sends when it decides to deploy.
 *
 * The rule itself is tested without the network in `lib/deploy-catch-up/decision.test.ts`. These
 * tests cover the two things only the edge can get wrong: the exact request that starts a
 * production deploy, and that a GitHub that answers with an error or an unexpected shape fails
 * the step rather than guessing and dispatching.
 */

const API = "https://api.github.com";
const TIP = "c".repeat(40);

const environment: Environment = {
  GITHUB_TOKEN: "token",
  GITHUB_REPOSITORY: "test/repo",
  GITHUB_API_URL: API,
};

const NOW = new Date("2026-12-11T12:00:00Z");
const BRANCH_URL = `${API}/repos/test/repo/branches/main`;
const RUNS_URL = `${API}/repos/test/repo/actions/workflows/deploy.yml/runs?head_sha=${TIP}`;
const DISPATCH_URL = `${API}/repos/test/repo/actions/workflows/deploy.yml/dispatches`;

/** The tip of `main`, committed `ageMs` before `NOW`, as `branches/main` reports it. */
function branchBody(ageMs: number): unknown {
  return {
    name: "main",
    commit: {
      sha: TIP,
      commit: {
        committer: { date: new Date(NOW.getTime() - ageMs).toISOString() },
      },
    },
  };
}

type Reply = { status?: number; body?: unknown; text?: string };

/** A `fetch` that answers only the URLs named, and 404s anything else, so a typo cannot pass. */
function mockFetch(replies: Record<string, Reply>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (url: string) => {
    const reply = replies[url];

    if (reply === undefined) {
      return new Response(JSON.stringify({ message: "Not Found" }), {
        status: 404,
      });
    }

    const status = reply.status ?? 200;

    if (status === 204) {
      return new Response(null, { status });
    }

    return new Response(reply.text ?? JSON.stringify(reply.body ?? {}), {
      status,
      headers: { "content-type": "application/json" },
    });
  });

  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock as unknown as ReturnType<typeof vi.fn>;
}

const originalFetch = global.fetch;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

const ELEVEN_MINUTES = 11 * 60 * 1000;

describe("the dispatch that starts a deploy", () => {
  it('is exactly POST .../deploy.yml/dispatches with {"ref":"main"}', async () => {
    const fetchMock = mockFetch({
      [BRANCH_URL]: { body: branchBody(ELEVEN_MINUTES) },
      [RUNS_URL]: { body: { workflow_runs: [] } },
      [DISPATCH_URL]: { status: 204 },
    });

    const decision = await catchUp(environment, NOW);

    expect(decision.dispatch).toBe(true);

    const dispatches = fetchMock.mock.calls.filter(
      ([url]) => url === DISPATCH_URL,
    );

    expect(dispatches).toHaveLength(1);

    const init = dispatches[0]![1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"ref":"main"}');
  });

  it("reads the runs for the tip from the documented head_sha query", async () => {
    const fetchMock = mockFetch({
      [BRANCH_URL]: { body: branchBody(ELEVEN_MINUTES) },
      [RUNS_URL]: { body: { workflow_runs: [] } },
      [DISPATCH_URL]: { status: 204 },
    });

    await catchUp(environment, NOW);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      BRANCH_URL,
      RUNS_URL,
      DISPATCH_URL,
    ]);
  });

  it("sends no ref but main, and names no workflow but deploy.yml", async () => {
    // The guarantee is structural rather than conventional: both are module constants, so there
    // is no code path that could send another. Asserted anyway, because a catch-up able to
    // deploy another ref would be a way around the `main`-only guards ADR 0014 depends on.
    expect(DEPLOY_REF).toBe("main");
    expect(DEPLOY_WORKFLOW_FILE).toBe("deploy.yml");

    const fetchMock = mockFetch({
      [BRANCH_URL]: { body: branchBody(ELEVEN_MINUTES) },
      [RUNS_URL]: { body: { workflow_runs: [] } },
      [DISPATCH_URL]: { status: 204 },
    });

    await catchUp(environment, NOW);

    for (const [url, init] of fetchMock.mock.calls as [
      string,
      RequestInit?,
    ][]) {
      const body = init?.body;

      if (typeof body === "string" && body.includes('"ref"')) {
        expect(JSON.parse(body)).toEqual({ ref: "main" });
      }

      expect(url).not.toContain("workflows/ci.yml");
    }
  });

  it("carries the token in a header and never in a URL", async () => {
    const fetchMock = mockFetch({
      [BRANCH_URL]: { body: branchBody(ELEVEN_MINUTES) },
      [RUNS_URL]: { body: { workflow_runs: [] } },
      [DISPATCH_URL]: { status: 204 },
    });

    await catchUp(environment, NOW);

    for (const [url, init] of fetchMock.mock.calls as [
      string,
      RequestInit?,
    ][]) {
      expect(url).not.toContain("token");
      expect(
        (init?.headers as Record<string, string> | undefined)?.authorization,
      ).toBe("Bearer token");
    }
  });
});

describe("when there is nothing to do", () => {
  it("does not dispatch for a tip that already has a run, of any conclusion", async () => {
    for (const run of [
      { head_sha: TIP, status: "completed", conclusion: "success" },
      { head_sha: TIP, status: "completed", conclusion: "failure" },
      { head_sha: TIP, status: "completed", conclusion: "cancelled" },
      { head_sha: TIP, status: "queued", conclusion: null },
    ]) {
      const fetchMock = mockFetch({
        [BRANCH_URL]: { body: branchBody(ELEVEN_MINUTES) },
        [RUNS_URL]: { body: { workflow_runs: [run] } },
      });

      const decision = await catchUp(environment, NOW);

      expect(decision.dispatch).toBe(false);
      expect(fetchMock.mock.calls.some(([url]) => url === DISPATCH_URL)).toBe(
        false,
      );
    }
  });

  it("does not dispatch inside the grace, even with no run at all", async () => {
    const fetchMock = mockFetch({
      [BRANCH_URL]: { body: branchBody(TIP_GRACE_MS - 1) },
      [RUNS_URL]: { body: { workflow_runs: [] } },
    });

    const decision = await catchUp(environment, NOW);

    expect(decision.verdict).toBe("tip-too-new");
    expect(fetchMock.mock.calls.some(([url]) => url === DISPATCH_URL)).toBe(
      false,
    );
  });
});

describe("when GitHub cannot be read", () => {
  it("fails loudly, naming the route and the status, rather than dispatching", async () => {
    const fetchMock = mockFetch({
      [BRANCH_URL]: { body: branchBody(ELEVEN_MINUTES) },
      [RUNS_URL]: { status: 500, text: "upstream exploded" },
    });

    await expect(catchUp(environment, NOW)).rejects.toThrow(
      /GitHub returned 500 for GET \/repos\/test\/repo\/actions\/workflows\/deploy\.yml\/runs/,
    );

    expect(fetchMock.mock.calls.some(([url]) => url === DISPATCH_URL)).toBe(
      false,
    );
  });

  it("never puts the token in the message it throws", async () => {
    mockFetch({ [BRANCH_URL]: { status: 403, text: "forbidden" } });

    const error = await fetchMainTip(environment).catch(
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("GitHub returned 403");
    expect((error as Error).message).not.toContain(environment.GITHUB_TOKEN);
  });

  it("refuses a branch response whose committer date has changed shape", async () => {
    const fetchMock = mockFetch({
      [BRANCH_URL]: {
        body: {
          name: "main",
          commit: { sha: TIP, commit: { committer: { date: "yesterday" } } },
        },
      },
    });

    await expect(catchUp(environment, NOW)).rejects.toThrow();
    expect(fetchMock.mock.calls.some(([url]) => url === DISPATCH_URL)).toBe(
      false,
    );
  });

  it("refuses a short SHA, which would silently match no run at all", async () => {
    mockFetch({
      [BRANCH_URL]: {
        body: {
          name: "main",
          commit: {
            sha: "c".repeat(7),
            commit: { committer: { date: NOW.toISOString() } },
          },
        },
      },
    });

    await expect(fetchMainTip(environment)).rejects.toThrow();
  });

  it("refuses a runs response that is not a list of runs", async () => {
    mockFetch({
      [BRANCH_URL]: { body: branchBody(ELEVEN_MINUTES) },
      [RUNS_URL]: { body: { workflow_runs: "none" } },
    });

    await expect(fetchDeployRuns(environment, TIP)).rejects.toThrow();
  });

  it("tolerates a run listing that omits status, conclusion and event", async () => {
    // The rule reads none of the three; only the log line does. A listing that drops them must
    // still count as a run for the tip, because counting it is what prevents a second deploy.
    mockFetch({
      [RUNS_URL]: { body: { workflow_runs: [{ head_sha: TIP }] } },
    });

    await expect(fetchDeployRuns(environment, TIP)).resolves.toEqual([
      { headSha: TIP, status: null, conclusion: null, event: null },
    ]);
  });
});
