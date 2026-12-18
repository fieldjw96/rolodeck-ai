// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { STATUS } from "../lib/foreman/labels";
import { recoverStaleClaims } from "../lib/foreman/stale-claim-recovery";
import {
  fetchBranchTip,
  fetchClaimEvent,
  fetchCloudBuildStatus,
  fetchLabelsOf,
  fetchNewestCommentAt,
  fetchOpenPullRequests,
  fetchRunningTickets,
  githubHost,
  postComment,
  setStatus,
} from "./cloud-foreman-stale-claim";

/**
 * Ticket #530: the stale-claim recovery's edge, against a mocked `fetch`, the same shape
 * `scripts/review-catch-up.test.ts` uses for its own catch-up. `lib/foreman/stale-claim.test.ts`
 * and `lib/foreman/stale-claim-recovery.test.ts` cover the decision and the orchestration against
 * a fake `Host`; what only this file can check is that each fetch reads GitHub's actual response
 * shape correctly and that a write sends the request GitHub expects.
 */

const ENVIRONMENT = {
  GITHUB_TOKEN: "token",
  GITHUB_REPOSITORY: "fieldjw96/rolodeck-ai",
  GITHUB_API_URL: "https://api.github.com",
  DRY_RUN: false,
};

const api = "https://api.github.com/repos/fieldjw96/rolodeck-ai";

type Reply = { status?: number; body?: unknown; text?: string };

/**
 * A `fetch` that answers whichever registered route prefix the request starts with, longest
 * prefix first, and 500s for anything unregistered — an unexpected request is a test failure,
 * not a quiet default.
 */
function mockFetch(routes: Record<string, Reply>) {
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    void init;
    const href = typeof url === "string" ? url : url.href;
    const match = Object.keys(routes)
      .sort((a, b) => b.length - a.length)
      .find((route) => href.startsWith(route));

    if (match === undefined) {
      return new Response(JSON.stringify({ message: "unexpected request" }), {
        status: 500,
      });
    }

    const reply = routes[match]!;
    const status = reply.status ?? 200;

    if (status === 204) {
      return new Response(null, { status });
    }
    if (reply.text !== undefined) {
      return new Response(reply.text, { status });
    }
    return new Response(JSON.stringify(reply.body ?? null), {
      status,
      headers: { "content-type": "application/json" },
    });
  });

  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

const originalFetch = global.fetch;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe("fetchRunningTickets", () => {
  it("reads number and label names, and skips a pull request the search returned", async () => {
    mockFetch({
      [`${api}/issues?labels=status%3Arunning`]: {
        body: [
          {
            number: 527,
            labels: [{ name: "lane:claude" }, { name: "status:running" }],
          },
          {
            number: 531,
            labels: [{ name: "status:running" }],
            pull_request: {},
          },
        ],
      },
    });

    const tickets = await fetchRunningTickets(ENVIRONMENT);

    expect(tickets).toEqual([
      { number: 527, labels: ["lane:claude", "status:running"] },
    ]);
  });
});

describe("fetchClaimEvent", () => {
  it("reads the newest labeled status:running event's actor and time", async () => {
    mockFetch({
      [`${api}/issues/527/timeline`]: {
        body: [
          {
            event: "labeled",
            label: { name: "status:running" },
            created_at: "2026-12-16T20:15:17Z",
            actor: { login: "fieldjw96" },
          },
          {
            event: "labeled",
            label: { name: "status:ready" },
            created_at: "2026-12-16T20:56:38Z",
            actor: { login: "fieldjw96" },
          },
          {
            event: "labeled",
            label: { name: "status:running" },
            created_at: "2026-12-16T21:21:40Z",
            actor: { login: "github-actions[bot]" },
          },
        ],
      },
    });

    const claim = await fetchClaimEvent(ENVIRONMENT, 527);

    expect(claim).toEqual({
      actor: "github-actions[bot]",
      at: new Date("2026-12-16T21:21:40Z"),
    });
  });

  it("returns null when there is no labeled status:running event", async () => {
    mockFetch({ [`${api}/issues/527/timeline`]: { body: [] } });
    expect(await fetchClaimEvent(ENVIRONMENT, 527)).toBeNull();
  });

  it("throws rather than guess when a labeled event has no actor", async () => {
    mockFetch({
      [`${api}/issues/527/timeline`]: {
        body: [
          {
            event: "labeled",
            label: { name: "status:running" },
            created_at: "2026-12-16T20:15:17Z",
            actor: null,
          },
        ],
      },
    });

    await expect(fetchClaimEvent(ENVIRONMENT, 527)).rejects.toThrow(/actor/);
  });
});

describe("fetchNewestCommentAt", () => {
  it("reads the newest comment's time", async () => {
    mockFetch({
      [`${api}/issues/527/comments`]: {
        body: [
          { created_at: "2026-12-16T20:30:00Z" },
          { created_at: "2026-12-16T20:56:36Z" },
        ],
      },
    });

    expect(await fetchNewestCommentAt(ENVIRONMENT, 527)).toEqual(
      new Date("2026-12-16T20:56:36Z"),
    );
  });

  it("returns null with no comments", async () => {
    mockFetch({ [`${api}/issues/527/comments`]: { body: [] } });
    expect(await fetchNewestCommentAt(ENVIRONMENT, 527)).toBeNull();
  });
});

describe("fetchBranchTip", () => {
  it("reads the commit date of an exact ref match", async () => {
    mockFetch({
      [`${api}/git/matching-refs/heads/ticket/527`]: {
        body: [{ ref: "refs/heads/ticket/527", object: { sha: "abc123" } }],
      },
      [`${api}/commits/abc123`]: {
        body: { commit: { committer: { date: "2026-12-16T21:00:00Z" } } },
      },
    });

    expect(await fetchBranchTip(ENVIRONMENT, "ticket/527")).toEqual(
      new Date("2026-12-16T21:00:00Z"),
    );
  });

  it("is an exact match: ticket/52 does not match ticket/527", async () => {
    mockFetch({
      [`${api}/git/matching-refs/heads/ticket/52`]: {
        body: [{ ref: "refs/heads/ticket/527", object: { sha: "abc123" } }],
      },
    });

    expect(await fetchBranchTip(ENVIRONMENT, "ticket/52")).toBeNull();
  });

  it("is null when the branch does not exist", async () => {
    mockFetch({
      [`${api}/git/matching-refs/heads/ticket/527`]: { body: [] },
    });
    expect(await fetchBranchTip(ENVIRONMENT, "ticket/527")).toBeNull();
  });
});

describe("fetchOpenPullRequests", () => {
  it("reads head branches and the Tickets each pull request closes, via GraphQL", async () => {
    mockFetch({
      "https://api.github.com/graphql": {
        body: {
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  {
                    number: 529,
                    headRefName: "ticket/527",
                    closingIssuesReferences: { nodes: [{ number: 527 }] },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      },
    });

    expect(await fetchOpenPullRequests(ENVIRONMENT)).toEqual([
      { number: 529, headRefName: "ticket/527", closesTickets: [527] },
    ]);
  });
});

describe("fetchCloudBuildStatus", () => {
  const runsRoute = `${api}/actions/workflows/cloud-foreman-build.yml/runs`;

  it("is unknown when a build is queued, regardless of any in_progress run", async () => {
    mockFetch({
      [`${runsRoute}?status=queued`]: { body: { workflow_runs: [{ id: 1 }] } },
    });

    expect(await fetchCloudBuildStatus(ENVIRONMENT)).toEqual({
      state: "unknown",
    });
  });

  it("is clear when nothing is queued or in progress", async () => {
    mockFetch({
      [`${runsRoute}?status=queued`]: { body: { workflow_runs: [] } },
      [`${runsRoute}?status=in_progress`]: { body: { workflow_runs: [] } },
    });

    expect(await fetchCloudBuildStatus(ENVIRONMENT)).toEqual({
      state: "clear",
    });
  });

  it("names the Ticket an in-progress run's log says it claimed", async () => {
    mockFetch({
      [`${runsRoute}?status=queued`]: { body: { workflow_runs: [] } },
      [`${runsRoute}?status=in_progress`]: {
        body: { workflow_runs: [{ id: 99 }] },
      },
      [`${api}/actions/runs/99/jobs`]: { body: { jobs: [{ id: 1234 }] } },
      [`${api}/actions/jobs/1234/logs`]: {
        text: "Claimed #527 (standard) on ticket/527, building with claude-sonnet-5.",
      },
    });

    expect(await fetchCloudBuildStatus(ENVIRONMENT)).toEqual({
      state: "building",
      ticket: 527,
    });
  });

  it("is clear when the log says the picker built nothing", async () => {
    mockFetch({
      [`${runsRoute}?status=queued`]: { body: { workflow_runs: [] } },
      [`${runsRoute}?status=in_progress`]: {
        body: { workflow_runs: [{ id: 99 }] },
      },
      [`${api}/actions/runs/99/jobs`]: { body: { jobs: [{ id: 1234 }] } },
      [`${api}/actions/jobs/1234/logs`]: {
        text: "Building nothing: no open Ticket is lane:claude and status:ready with no open blocker",
      },
    });

    expect(await fetchCloudBuildStatus(ENVIRONMENT)).toEqual({
      state: "clear",
    });
  });

  it("is unknown when the in-progress job's log cannot be read (the common 404)", async () => {
    mockFetch({
      [`${runsRoute}?status=queued`]: { body: { workflow_runs: [] } },
      [`${runsRoute}?status=in_progress`]: {
        body: { workflow_runs: [{ id: 99 }] },
      },
      [`${api}/actions/runs/99/jobs`]: { body: { jobs: [{ id: 1234 }] } },
      [`${api}/actions/jobs/1234/logs`]: { status: 404, text: "" },
    });

    expect(await fetchCloudBuildStatus(ENVIRONMENT)).toEqual({
      state: "unknown",
    });
  });
});

describe("writes", () => {
  it("setStatus adds the label and removes the rest, ignoring one already absent", async () => {
    const fetchMock = mockFetch({
      // Every removal 404s — none of these labels is actually on the issue — and that must not
      // fail the call.
      [`${api}/issues/527/labels/`]: { status: 404, body: {} },
      [`${api}/issues/527/labels`]: { status: 200, body: [] },
    });

    await setStatus(ENVIRONMENT, 527, STATUS.ready, [
      STATUS.draft,
      STATUS.running,
      STATUS.ready,
    ]);

    const calls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(calls).toContain(`${api}/issues/527/labels`);
    expect(calls.some((url) => url.includes("/labels/status%3Adraft"))).toBe(
      true,
    );
    expect(calls.some((url) => url.includes("/labels/status%3Arunning"))).toBe(
      true,
    );
    // `add` is never also removed.
    expect(calls.some((url) => url.endsWith("/labels/status%3Aready"))).toBe(
      false,
    );
  });

  it("postComment sends the body as JSON", async () => {
    const fetchMock = mockFetch({
      [`${api}/issues/527/comments`]: { status: 201, body: {} },
    });

    await postComment(ENVIRONMENT, 527, "<!-- foreman:stale-claim -->\nhi");

    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      body: "<!-- foreman:stale-claim -->\nhi",
    });
  });

  it("fetchLabelsOf reads the issue's current labels", async () => {
    mockFetch({
      [`${api}/issues/527`]: {
        body: { labels: [{ name: "lane:claude" }, { name: "status:ready" }] },
      },
    });

    expect(await fetchLabelsOf(ENVIRONMENT, 527)).toEqual([
      "lane:claude",
      "status:ready",
    ]);
  });
});

describe("githubHost end to end", () => {
  it("returns a stale laptop claim to status:ready through the real host", async () => {
    const runsRoute = `${api}/actions/workflows/cloud-foreman-build.yml/runs`;
    const fetchMock = mockFetch({
      [`${api}/issues?labels=status%3Arunning`]: {
        body: [
          {
            number: 527,
            labels: [{ name: "lane:claude" }, { name: "status:running" }],
          },
        ],
      },
      [`${api}/issues/527/timeline`]: {
        body: [
          {
            event: "labeled",
            label: { name: "status:running" },
            created_at: "2026-12-16T19:00:00Z",
            actor: { login: "fieldjw96" },
          },
        ],
      },
      [`${api}/issues/527/comments`]: { body: [] },
      [`${api}/git/matching-refs/heads/ticket/527`]: { body: [] },
      "https://api.github.com/graphql": {
        body: {
          data: {
            repository: {
              pullRequests: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      },
      [`${runsRoute}?status=queued`]: { body: { workflow_runs: [] } },
      [`${runsRoute}?status=in_progress`]: { body: { workflow_runs: [] } },
      [`${api}/issues/527`]: {
        body: { labels: [{ name: "lane:claude" }, { name: "status:running" }] },
      },
      [`${api}/issues/527/labels/`]: { status: 404, body: {} },
      [`${api}/issues/527/labels`]: { status: 200, body: [] },
    });

    const host = githubHost(
      { ...ENVIRONMENT, DRY_RUN: false },
      () => undefined,
    );
    const outcomes = await recoverStaleClaims(host, { dryRun: false });

    expect(outcomes).toEqual([
      expect.objectContaining({ number: 527, decision: "returned" }),
    ]);

    const postedComment = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url) === `${api}/issues/527/comments` && init?.method === "POST",
    );
    expect(postedComment).toBeDefined();
    expect(JSON.parse(String(postedComment?.[1]?.body)).body).toContain(
      "<!-- foreman:stale-claim -->",
    );

    const addedLabel = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url) === `${api}/issues/527/labels` && init?.method === "POST",
    );
    expect(addedLabel).toBeDefined();
    expect(JSON.parse(String(addedLabel?.[1]?.body))).toEqual({
      labels: ["status:ready"],
    });
  });
});
