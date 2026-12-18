// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  armAutoMerge,
  listOpenPullRequests,
  maintainPullRequest,
  pullComments,
  ticketIsRunning,
  updateBranch,
  type FetchedPullRequest,
} from "./cloud-foreman-pr-maintenance";

const environment = {
  GITHUB_TOKEN: "test-token",
  GITHUB_REPOSITORY: "fieldjw96/rolodeck-ai",
  GITHUB_API_URL: "https://api.github.com",
};

/** A queue of responses returned in call order, so each test states exactly what it expects. */
function queueFetch(
  responses: { status?: number; body: unknown }[],
): ReturnType<typeof vi.fn> {
  const queue = [...responses];
  const fetchMock = vi.fn(async () => {
    const next = queue.shift();
    if (next === undefined)
      throw new Error(
        "fetch called more times than the test queued responses for",
      );
    return new Response(next.body === null ? "" : JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listOpenPullRequests", () => {
  it("maps a GraphQL pull request node to OpenPullRequest, deriving the Gate's check fields", () => {
    const node = {
      id: "PR_kwabc",
      number: 127,
      headRefName: "ticket/121",
      body: "Closes #121",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      autoMergeRequest: null,
      commits: {
        nodes: [
          {
            commit: {
              committedDate: "2026-09-13T19:42:37Z",
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    {
                      __typename: "CheckRun",
                      name: "review",
                      conclusion: "FAILURE",
                      completedAt: "2026-09-14T02:55:34Z",
                    },
                    {
                      __typename: "CheckRun",
                      name: "ci",
                      conclusion: "SUCCESS",
                      completedAt: "2026-09-14T02:50:00Z",
                    },
                  ],
                },
              },
            },
          },
        ],
      },
      reviews: { nodes: [] },
    };

    queueFetch([
      {
        body: {
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [node],
              },
            },
          },
        },
      },
    ]);

    return listOpenPullRequests(environment, "fieldjw96/rolodeck-ai").then(
      (pulls) => {
        expect(pulls).toHaveLength(1);
        const pr = pulls[0]!;
        expect(pr.issue).toBe(121);
        expect(pr.gateCheckOnHead).toBe(true);
        expect(pr.gateCheckFailedAt).toBe("2026-09-14T02:55:34Z");
        expect(pr.failedChecks).toEqual(["review"]);
        expect(pr.autoMergeArmed).toBe(false);
        expect(pr.isDraft).toBe(false);
      },
    );
  });

  it("carries a draft pull request's isDraft through unchanged", () => {
    const node = {
      id: "PR_draft",
      number: 128,
      headRefName: "ticket/122",
      body: "Closes #122",
      isDraft: true,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      autoMergeRequest: null,
      commits: { nodes: [] },
      reviews: { nodes: [] },
    };

    queueFetch([
      {
        body: {
          data: {
            repository: {
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [node],
              },
            },
          },
        },
      },
    ]);

    return listOpenPullRequests(environment, "fieldjw96/rolodeck-ai").then(
      (pulls) => {
        expect(pulls[0]!.isDraft).toBe(true);
      },
    );
  });

  it("follows pagination across pages", async () => {
    const page = (
      number: number,
      hasNextPage: boolean,
      endCursor: string | null,
    ) => ({
      body: {
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage, endCursor },
              nodes: [
                {
                  id: `PR_${number}`,
                  number,
                  headRefName: `ticket/${number}`,
                  body: `Closes #${number}`,
                  isDraft: false,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  autoMergeRequest: { enabledAt: "2026-09-13T00:00:00Z" },
                  commits: { nodes: [] },
                  reviews: { nodes: [] },
                },
              ],
            },
          },
        },
      },
    });

    queueFetch([page(1, true, "cursor-1"), page(2, false, null)]);

    const pulls = await listOpenPullRequests(
      environment,
      "fieldjw96/rolodeck-ai",
    );
    expect(pulls.map((p) => p.number)).toEqual([1, 2]);
    expect(pulls.every((p) => p.autoMergeArmed)).toBe(true);
  });
});

describe("pullComments", () => {
  it("maps GitHub's created_at to createdAt", async () => {
    queueFetch([
      { body: [{ body: "/review", created_at: "2026-09-13T11:00:00Z" }] },
    ]);
    const comments = await pullComments(
      environment,
      "fieldjw96/rolodeck-ai",
      127,
    );
    expect(comments).toEqual([
      { body: "/review", createdAt: "2026-09-13T11:00:00Z" },
    ]);
  });
});

describe("armAutoMerge", () => {
  it("posts the enablePullRequestAutoMerge mutation for this pull request's node id", async () => {
    const fetchMock = queueFetch([
      {
        body: {
          data: { enablePullRequestAutoMerge: { clientMutationId: null } },
        },
      },
    ]);
    const pr = { id: "PR_kwabc" } as FetchedPullRequest;

    await armAutoMerge(environment, pr);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      variables: { id: string };
    };
    expect(body.variables.id).toBe("PR_kwabc");
  });

  it("surfaces a GraphQL error rather than swallowing it", async () => {
    queueFetch([
      {
        body: {
          errors: [{ message: "Pull request Auto merge is already enabled." }],
        },
      },
    ]);
    await expect(
      armAutoMerge(environment, { id: "PR_kwabc" } as FetchedPullRequest),
    ).rejects.toThrow(/already enabled/);
  });
});

describe("updateBranch", () => {
  it("PUTs to the update-branch endpoint", async () => {
    const fetchMock = queueFetch([
      {
        status: 202,
        body: { message: "Updating pull request branch.", url: "" },
      },
    ]);
    await updateBranch(environment, "fieldjw96/rolodeck-ai", 127);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://api.github.com/repos/fieldjw96/rolodeck-ai/pulls/127/update-branch",
    );
    expect(init.method).toBe("PUT");
  });
});

describe("ticketIsRunning", () => {
  it("is true when the Ticket carries status:running", async () => {
    queueFetch([
      {
        body: { labels: [{ name: "status:running" }, { name: "lane:claude" }] },
      },
    ]);
    expect(
      await ticketIsRunning(environment, "fieldjw96/rolodeck-ai", 121),
    ).toBe(true);
  });

  it("is false otherwise, and tolerates GitHub's bare-string label shape", async () => {
    queueFetch([{ body: { labels: ["status:review", "lane:claude"] } }]);
    expect(
      await ticketIsRunning(environment, "fieldjw96/rolodeck-ai", 121),
    ).toBe(false);
  });
});

const basePr = (
  over: Partial<FetchedPullRequest> = {},
): FetchedPullRequest => ({
  id: "PR_kwabc",
  repo: "fieldjw96/rolodeck-ai",
  number: 127,
  branch: "ticket/121",
  issue: 121,
  lastCommitAt: "2026-09-13T19:42:37Z",
  gateVerdict: "CHANGES_REQUESTED",
  gateVerdictAt: "2026-09-13T18:22:32Z",
  failedChecks: [],
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  autoMergeArmed: true,
  gateCheckFailedAt: null,
  gateCheckOnHead: true,
  isDraft: false,
  ...over,
});

describe("maintainPullRequest", () => {
  it("skips a draft pull request entirely: no arming, updating, review request or stuck report", async () => {
    const fetchMock = queueFetch([]);

    await maintainPullRequest(
      environment,
      basePr({
        isDraft: true,
        autoMergeArmed: false,
        mergeState: "BEHIND",
        gateVerdict: null,
        gateVerdictAt: null,
      }),
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("arms auto-merge and updates a behind branch, then stops once the pull request is ready to merge", async () => {
    const fetchMock = queueFetch([
      {
        body: {
          data: { enablePullRequestAutoMerge: { clientMutationId: null } },
        },
      }, // arm
      { status: 202, body: { message: "ok" } }, // update-branch
    ]);

    await maintainPullRequest(
      environment,
      basePr({
        autoMergeArmed: false,
        mergeState: "BEHIND",
        gateVerdict: "APPROVED",
        gateVerdictAt: "2026-09-13T19:42:37Z", // same instant as lastCommitAt: approval covers this code
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map((call) => call[0] as string);
    expect(urls[0]).toContain("/graphql");
    expect(urls[1]).toContain("/update-branch");
  });

  it("asks for a fresh review on a waiting pull request nobody has asked about", async () => {
    const fetchMock = queueFetch([
      { body: [] }, // comments
      { body: { id: 1 } }, // the posted comment
    ]);

    await maintainPullRequest(environment, basePr());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect((JSON.parse(init.body as string) as { body: string }).body).toBe(
      "/review",
    );
  });

  it("does not ask twice for the same commit, and does not report stuck while a Run is on it", async () => {
    const fetchMock = queueFetch([
      { body: [{ body: "/review", created_at: "2026-09-13T19:43:00Z" }] }, // already asked, after the commit
      { body: { labels: [{ name: "status:running" }] } }, // the Ticket's own Run is live
    ]);

    await maintainPullRequest(environment, basePr());

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports a stall once a waiting pull request has been quiet past the threshold with no live Run", async () => {
    const quiet = "2026-09-13T12:00:00Z";
    const now = new Date(new Date(quiet).getTime() + 3 * 60 * 60 * 1000 + 1000);

    const fetchMock = queueFetch([
      { body: [] }, // comments: no one has asked
      { body: { labels: [] } }, // no live Run
      { body: { id: 1 } }, // the stuck report comment
    ]);

    vi.useFakeTimers();
    vi.setSystemTime(now);

    await maintainPullRequest(
      environment,
      basePr({
        gateVerdict: null,
        gateVerdictAt: null,
        lastCommitAt: quiet,
        mergeState: "BLOCKED",
      }),
    );

    vi.useRealTimers();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [, init] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(
      (JSON.parse(init.body as string) as { body: string }).body,
    ).toContain("<!-- foreman:stuck -->");
  });

  it("still updates the branch and follows up on review after arming fails", async () => {
    const fetchMock = queueFetch([
      {
        body: {
          errors: [{ message: "Pull request Auto merge is already enabled." }],
        },
      }, // arm: fails
      { status: 202, body: { message: "ok" } }, // update-branch: still runs
      { body: [] }, // comments: still runs
      { body: { id: 1 } }, // the posted review request
    ]);

    await maintainPullRequest(
      environment,
      basePr({ autoMergeArmed: false, mergeState: "BEHIND" }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    const [, init] = fetchMock.mock.calls[3] as [string, RequestInit];
    expect((JSON.parse(init.body as string) as { body: string }).body).toBe(
      "/review",
    );
  });

  it("leaves a ready-to-merge pull request alone once armed and current", async () => {
    const fetchMock = queueFetch([]);

    await maintainPullRequest(
      environment,
      basePr({
        gateVerdict: "APPROVED",
        gateVerdictAt: "2026-09-13T19:42:37Z",
      }),
    );

    // classifyPullRequest reads "ready-to-merge" here, so there is nothing left for this
    // pull request to need: no review to ask for and no stall to report.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The Gate check can stay on a previous head after a branch update while the APPROVED
  // verdict still looks newer than the commit. classifyPullRequest must read that as
  // waiting (not ready-to-merge), or maintainPullRequest never reaches needsReviewRequest.
  it("asks for a fresh review when approved but the Gate check is missing from the head", async () => {
    const fetchMock = queueFetch([
      { body: [] }, // comments: nobody has asked yet
      { body: { id: 1 } }, // the posted /review
    ]);

    await maintainPullRequest(
      environment,
      basePr({
        gateVerdict: "APPROVED",
        gateVerdictAt: "2026-09-13T19:42:37Z",
        lastCommitAt: "2026-09-13T19:42:37Z",
        gateCheckOnHead: false,
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect((JSON.parse(init.body as string) as { body: string }).body).toBe(
      "/review",
    );
  });
});
