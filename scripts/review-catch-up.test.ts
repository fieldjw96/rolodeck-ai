// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  catchUp,
  dispatchReview,
  fetchActiveReviewRunTitles,
  fetchCheckRunNames,
  fetchHeadCommittedAt,
  fetchOpenPullRequests,
  wasLatestReviewRunRefusedForActor,
} from "./review-catch-up";

/**
 * Ticket #516: the catch-up's edge, against a mocked `fetch`.
 *
 * Two things are asserted here that the rule's own tests in `lib/review-catch-up/rule.test.ts`
 * cannot. The dispatch request itself — route, method and body — because that request is the
 * whole output of this script and a wrong body is a 422 nobody reads. And that a GitHub API
 * error fails the pass loudly instead of being read as "nothing to dispatch": silence is
 * indistinguishable from a healthy queue, which is the failure this script exists to notice.
 */

const ENVIRONMENT = {
  GITHUB_TOKEN: "token",
  GITHUB_REPOSITORY: "fieldjw96/rolodeck-ai",
  GITHUB_API_URL: "https://api.github.com",
};

const NOW = new Date("2026-12-11T12:00:00Z");
const SETTLED = new Date(NOW.getTime() - 60 * 60 * 1000).toISOString();

type Reply = { status?: number; body?: unknown; text?: string };

/**
 * A `fetch` that answers whichever registered route prefix the request starts with, longest
 * prefix first so `/commits/<sha>/check-runs` wins over `/commits/<sha>`, and 500s for anything
 * unregistered — an unexpected request is a test failure, not a quiet default.
 */
function mockFetch(routes: Record<string, Reply>) {
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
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

    // `init` is named only so that `fetchMock.mock.calls` types the request options the
    // dispatch assertions read back; the reply itself does not depend on them.
    void init;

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

const api = `https://api.github.com/repos/fieldjw96/rolodeck-ai`;

/** One pull request, its commit, its check runs, the Gate's active runs, and the dispatch. */
function stuckPullRequestRoutes(
  overrides: Record<string, Reply> = {},
): Record<string, Reply> {
  return {
    [`${api}/pulls?state=open`]: {
      body: [
        {
          number: 512,
          draft: false,
          base: { ref: "main" },
          head: { sha: "49614bf" },
        },
      ],
    },
    [`${api}/commits/49614bf`]: {
      body: { commit: { committer: { date: SETTLED } } },
    },
    [`${api}/commits/49614bf/check-runs`]: {
      body: {
        total_count: 2,
        check_runs: [{ name: "ci" }, { name: "perf" }],
      },
    },
    [`${api}/actions/workflows/claude-review.yml/runs`]: {
      body: { workflow_runs: [] },
    },
    [`${api}/actions/workflows/claude-review.yml/dispatches`]: { status: 204 },
    ...overrides,
  };
}

const originalFetch = global.fetch;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe("dispatchReview", () => {
  it("posts the pull request number to claude-review.yml's dispatch route, on main", async () => {
    const fetchMock = mockFetch({
      [`${api}/actions/workflows/claude-review.yml/dispatches`]: {
        status: 204,
      },
    });

    await dispatchReview(ENVIRONMENT, 512);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe(
      "https://api.github.com/repos/fieldjw96/rolodeck-ai/actions/workflows/claude-review.yml/dispatches",
    );
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      ref: "main",
      inputs: { pull_request: "512" },
    });
    expect((init?.headers as Record<string, string>)["content-type"]).toBe(
      "application/json",
    );
  });

  it("does not fail on the empty 204 body a dispatch answers with", async () => {
    mockFetch({
      [`${api}/actions/workflows/claude-review.yml/dispatches`]: {
        status: 204,
      },
    });

    await expect(dispatchReview(ENVIRONMENT, 512)).resolves.toBeUndefined();
  });

  it("fails loudly, without the token in the message, when the dispatch is refused", async () => {
    mockFetch({
      [`${api}/actions/workflows/claude-review.yml/dispatches`]: {
        status: 422,
        body: { message: "Required input 'pull_request' not provided" },
      },
    });

    const error = await dispatchReview(ENVIRONMENT, 512).catch(
      (thrown: unknown) => thrown,
    );

    expect(String(error)).toMatch(/GitHub returned 422 for POST/);
    expect(String(error)).not.toContain(ENVIRONMENT.GITHUB_TOKEN);
  });
});

describe("catchUp", () => {
  it("dispatches for a pull request whose settled head carries no review check", async () => {
    const fetchMock = mockFetch(stuckPullRequestRoutes());

    await expect(catchUp(ENVIRONMENT, NOW)).resolves.toEqual([512]);

    const dispatches = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith("/dispatches"),
    );

    expect(dispatches).toHaveLength(1);
    expect(JSON.parse(String(dispatches[0]![1]?.body))).toEqual({
      ref: "main",
      inputs: { pull_request: "512" },
    });
  });

  it("dispatches nothing when the head already carries a review check", async () => {
    const fetchMock = mockFetch(
      stuckPullRequestRoutes({
        [`${api}/commits/49614bf/check-runs`]: {
          body: {
            total_count: 2,
            check_runs: [{ name: "ci" }, { name: "review" }],
          },
        },
      }),
    );

    await expect(catchUp(ENVIRONMENT, NOW)).resolves.toEqual([]);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/dispatches")),
    ).toBe(false);
  });

  it("dispatches nothing when a review for that pull request is already queued", async () => {
    const fetchMock = mockFetch(
      stuckPullRequestRoutes({
        [`${api}/actions/workflows/claude-review.yml/runs`]: {
          body: {
            workflow_runs: [
              { name: "Claude Review", display_title: "Claude Review #512" },
            ],
          },
        },
      }),
    );

    await expect(catchUp(ENVIRONMENT, NOW)).resolves.toEqual([]);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/dispatches")),
    ).toBe(false);
  });

  it("asks for nothing about a draft pull request beyond the listing", async () => {
    const fetchMock = mockFetch({
      [`${api}/pulls?state=open`]: {
        body: [
          {
            number: 512,
            draft: true,
            base: { ref: "main" },
            head: { sha: "49614bf" },
          },
        ],
      },
    });

    await expect(catchUp(ENVIRONMENT, NOW)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails the pass when the pull request listing errors, rather than dispatching nothing quietly", async () => {
    const fetchMock = mockFetch({
      [`${api}/pulls?state=open`]: {
        status: 403,
        body: { message: "Resource not accessible by integration" },
      },
    });

    await expect(catchUp(ENVIRONMENT, NOW)).rejects.toThrow(
      /GitHub returned 403 for GET/,
    );
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/dispatches")),
    ).toBe(false);
  });

  it("fails the pass when the check-runs listing errors, and dispatches nothing first", async () => {
    const fetchMock = mockFetch(
      stuckPullRequestRoutes({
        [`${api}/commits/49614bf/check-runs`]: {
          status: 500,
          body: { message: "Server Error" },
        },
      }),
    );

    await expect(catchUp(ENVIRONMENT, NOW)).rejects.toThrow(
      /GitHub returned 500 for GET/,
    );
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/dispatches")),
    ).toBe(false);
  });

  it("fails the pass when a response has changed shape, naming the field", async () => {
    mockFetch(
      stuckPullRequestRoutes({
        [`${api}/commits/49614bf`]: {
          body: { commit: { committer: {} } },
        },
      }),
    );

    await expect(catchUp(ENVIRONMENT, NOW)).rejects.toThrow(/date/);
  });

  /**
   * Ticket #523. `scripts/review-catch-up.ts` cannot tell a bot-dispatch refusal apart from any
   * other failure by the check run alone, since `claude-review.yml`'s own "Post a check" step
   * posts the same generic summary either way (deliberately left unchanged — see that Ticket's
   * Acceptance Criteria). So it goes to the actual run behind the check: the workflow runs
   * listing, that run's one job, and that job's raw log, where the refused actor's error
   * actually appears.
   */
  describe("Ticket #523: retrying a failed bot-dispatch refusal", () => {
    const refusedRoutes = (overrides: Record<string, Reply> = {}) =>
      stuckPullRequestRoutes({
        [`${api}/commits/49614bf/check-runs`]: {
          body: {
            total_count: 1,
            check_runs: [
              { name: "review", conclusion: "failure", started_at: SETTLED },
            ],
          },
        },
        [`${api}/actions/workflows/claude-review.yml/runs?status=completed`]: {
          body: {
            workflow_runs: [
              {
                id: 9001,
                conclusion: "failure",
                display_title: "Claude Review #512",
              },
            ],
          },
        },
        [`${api}/actions/runs/9001/jobs`]: {
          body: { jobs: [{ id: 42 }] },
        },
        ...overrides,
      });

    it("dispatches again when the job log names the non-human-actor refusal", async () => {
      const fetchMock = mockFetch(
        refusedRoutes({
          [`${api}/actions/jobs/42/logs`]: {
            text:
              "Actor type: Bot\n" +
              "##[error]Action failed with error: Workflow initiated by non-human " +
              "actor: github-actions (type: Bot). Add bot to allowed_bots list or " +
              "use '*' to allow all bots.\n",
          },
        }),
      );

      await expect(catchUp(ENVIRONMENT, NOW)).resolves.toEqual([512]);
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith("/dispatches"),
        ),
      ).toBe(true);
    });

    it("does not dispatch again when the job log names a different failure", async () => {
      const fetchMock = mockFetch(
        refusedRoutes({
          [`${api}/actions/jobs/42/logs`]: {
            text: "##[error]Action failed with error: some other crash entirely\n",
          },
        }),
      );

      await expect(catchUp(ENVIRONMENT, NOW)).resolves.toEqual([]);
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).endsWith("/dispatches"),
        ),
      ).toBe(false);
    });

    it("does not dispatch again once it has already retried twice", async () => {
      mockFetch(
        refusedRoutes({
          [`${api}/commits/49614bf/check-runs`]: {
            body: {
              total_count: 3,
              check_runs: [
                { name: "review", conclusion: "failure", started_at: SETTLED },
                {
                  name: "review",
                  conclusion: "failure",
                  started_at: new Date(
                    new Date(SETTLED).getTime() + 1000,
                  ).toISOString(),
                },
                {
                  name: "review",
                  conclusion: "failure",
                  started_at: new Date(
                    new Date(SETTLED).getTime() + 2000,
                  ).toISOString(),
                },
              ],
            },
          },
          [`${api}/actions/jobs/42/logs`]: {
            text: "##[error]Action failed with error: Workflow initiated by non-human actor: github-actions (type: Bot).\n",
          },
        }),
      );

      await expect(catchUp(ENVIRONMENT, NOW)).resolves.toEqual([]);
    });

    it("does not read any job log when the review check has not failed", async () => {
      const fetchMock = mockFetch(stuckPullRequestRoutes());

      await catchUp(ENVIRONMENT, NOW);

      expect(
        fetchMock.mock.calls.some(([url]) => String(url).includes("/logs")),
      ).toBe(false);
    });
  });
});

describe("the fetching helpers", () => {
  it("lists open pull requests oldest first, following pages", async () => {
    const fetchMock = mockFetch(stuckPullRequestRoutes());

    const pullRequests = await fetchOpenPullRequests(ENVIRONMENT);

    expect(pullRequests.map((pullRequest) => pullRequest.number)).toEqual([
      512,
    ]);
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      "sort=created&direction=asc",
    );
  });

  it("reads the head commit's committer date, not its author date", async () => {
    mockFetch({
      [`${api}/commits/49614bf`]: {
        body: {
          commit: {
            author: { date: "2026-01-01T00:00:00Z" },
            committer: { date: SETTLED },
          },
        },
      },
    });

    await expect(fetchHeadCommittedAt(ENVIRONMENT, "49614bf")).resolves.toEqual(
      new Date(SETTLED),
    );
  });

  it("asks for every check run on the head, not only the latest of each name", async () => {
    const fetchMock = mockFetch({
      [`${api}/commits/49614bf/check-runs`]: {
        body: { total_count: 1, check_runs: [{ name: "review" }] },
      },
    });

    await expect(fetchCheckRunNames(ENVIRONMENT, "49614bf")).resolves.toEqual([
      "review",
    ]);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("filter=all");
  });

  it("asks for both queued and in-progress review runs, and reads both title fields", async () => {
    const fetchMock = mockFetch({
      [`${api}/actions/workflows/claude-review.yml/runs`]: {
        body: {
          workflow_runs: [
            { name: "Claude Review #509", display_title: null },
            { display_title: "Claude Review #506" },
          ],
        },
      },
    });

    await expect(fetchActiveReviewRunTitles(ENVIRONMENT)).resolves.toEqual([
      "Claude Review #509",
      "Claude Review #506",
      "Claude Review #509",
      "Claude Review #506",
    ]);

    const statuses = fetchMock.mock.calls.map(([url]) => String(url));
    expect(statuses.some((url) => url.includes("status=queued"))).toBe(true);
    expect(statuses.some((url) => url.includes("status=in_progress"))).toBe(
      true,
    );
  });

  describe("wasLatestReviewRunRefusedForActor", () => {
    it("is true when the most recent failed run for this pull request logged the refusal", async () => {
      mockFetch({
        [`${api}/actions/workflows/claude-review.yml/runs?status=completed`]: {
          body: {
            workflow_runs: [
              {
                id: 9001,
                conclusion: "failure",
                display_title: "Claude Review #512",
              },
            ],
          },
        },
        [`${api}/actions/runs/9001/jobs`]: { body: { jobs: [{ id: 42 }] } },
        [`${api}/actions/jobs/42/logs`]: {
          text: "Workflow initiated by non-human actor: github-actions (type: Bot).",
        },
      });

      await expect(
        wasLatestReviewRunRefusedForActor(ENVIRONMENT, 512),
      ).resolves.toBe(true);
    });

    it("is false when that run's job log names a different failure", async () => {
      mockFetch({
        [`${api}/actions/workflows/claude-review.yml/runs?status=completed`]: {
          body: {
            workflow_runs: [
              {
                id: 9001,
                conclusion: "failure",
                display_title: "Claude Review #512",
              },
            ],
          },
        },
        [`${api}/actions/runs/9001/jobs`]: { body: { jobs: [{ id: 42 }] } },
        [`${api}/actions/jobs/42/logs`]: {
          text: "##[error]Action failed with error: some other crash entirely",
        },
      });

      await expect(
        wasLatestReviewRunRefusedForActor(ENVIRONMENT, 512),
      ).resolves.toBe(false);
    });

    it("ignores a failed run for a different pull request, and one that is not the newest", async () => {
      mockFetch({
        [`${api}/actions/workflows/claude-review.yml/runs?status=completed`]: {
          body: {
            workflow_runs: [
              // Newest first, as GitHub lists them: #509 here is not this pull request's run.
              {
                id: 9002,
                conclusion: "failure",
                display_title: "Claude Review #509",
              },
              {
                id: 9001,
                conclusion: "failure",
                display_title: "Claude Review #512",
              },
            ],
          },
        },
        [`${api}/actions/runs/9001/jobs`]: { body: { jobs: [{ id: 42 }] } },
        [`${api}/actions/jobs/42/logs`]: {
          text: "Workflow initiated by non-human actor: github-actions (type: Bot).",
        },
      });

      await expect(
        wasLatestReviewRunRefusedForActor(ENVIRONMENT, 512),
      ).resolves.toBe(true);
    });

    it("is false when the newest matching run was cancelled, even if an older one was a refusal", async () => {
      // A cancellation is never the actor refusal -- that is always a thrown error, which
      // always concludes a run `failure`. The newest matching run must be judged on its own
      // conclusion rather than falling through to an older, unrelated failure.
      mockFetch({
        [`${api}/actions/workflows/claude-review.yml/runs?status=completed`]: {
          body: {
            workflow_runs: [
              {
                id: 9002,
                conclusion: "cancelled",
                display_title: "Claude Review #512",
              },
              {
                id: 9001,
                conclusion: "failure",
                display_title: "Claude Review #512",
              },
            ],
          },
        },
        [`${api}/actions/runs/9001/jobs`]: { body: { jobs: [{ id: 42 }] } },
        [`${api}/actions/jobs/42/logs`]: {
          text: "Workflow initiated by non-human actor: github-actions (type: Bot).",
        },
      });

      await expect(
        wasLatestReviewRunRefusedForActor(ENVIRONMENT, 512),
      ).resolves.toBe(false);
    });

    it("is false when no completed run matches this pull request at all", async () => {
      mockFetch({
        [`${api}/actions/workflows/claude-review.yml/runs?status=completed`]: {
          body: { workflow_runs: [] },
        },
      });

      await expect(
        wasLatestReviewRunRefusedForActor(ENVIRONMENT, 512),
      ).resolves.toBe(false);
    });

    it("is false, not thrown, when the job log has expired", async () => {
      mockFetch({
        [`${api}/actions/workflows/claude-review.yml/runs?status=completed`]: {
          body: {
            workflow_runs: [
              {
                id: 9001,
                conclusion: "failure",
                display_title: "Claude Review #512",
              },
            ],
          },
        },
        [`${api}/actions/runs/9001/jobs`]: { body: { jobs: [{ id: 42 }] } },
        [`${api}/actions/jobs/42/logs`]: { status: 410 },
      });

      await expect(
        wasLatestReviewRunRefusedForActor(ENVIRONMENT, 512),
      ).resolves.toBe(false);
    });
  });
});
