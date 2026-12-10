// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

import { fetchPitchIssues } from "./cloud-foreman-scout-check";

/**
 * Ticket #498: `fetchPitchIssues` is the GitHub-fetching edge for the already-filed-today
 * check; the decision itself (`alreadyFiledToday`) is tested without the network in
 * `lib/foreman/pitches.test.ts`. These tests cover what this edge does with GitHub's shape:
 * excludes pull requests, paginates, and tolerates both label shapes the issues endpoint can
 * return.
 */

const environment = {
  GITHUB_TOKEN: "token",
  GITHUB_REPOSITORY: "test/repo",
  GITHUB_API_URL: "https://api.github.com",
  PACIFIC_DATE: "2026-12-07",
  GITHUB_OUTPUT: "/dev/null",
};

function mockFetch(pages: unknown[][]) {
  const fetchMock = vi.fn(async (url: string) => {
    const match = /[?&]page=(\d+)/.exec(url);
    const page = match ? Number(match[1]) : 1;
    return new Response(JSON.stringify(pages[page - 1] ?? []), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("fetchPitchIssues", () => {
  it("excludes pull requests, which the issues endpoint also returns", async () => {
    mockFetch([
      [
        {
          labels: ["pitch"],
          body: "a Pitch",
          created_at: "2026-12-07T10:00:00Z",
        },
        {
          labels: ["pitch"],
          body: "actually a PR",
          created_at: "2026-12-07T11:00:00Z",
          pull_request: { url: "https://api.github.com/..." },
        },
      ],
    ]);

    const issues = await fetchPitchIssues(environment);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.body).toBe("a Pitch");
  });

  it("accepts both label shapes GitHub's REST API can return", async () => {
    mockFetch([
      [
        {
          labels: ["pitch"],
          body: "string labels",
          created_at: "2026-12-07T10:00:00Z",
        },
        {
          labels: [{ name: "pitch" }],
          body: "object labels",
          created_at: "2026-12-07T10:00:00Z",
        },
      ],
    ]);

    const issues = await fetchPitchIssues(environment);
    expect(issues.map((i) => i.labels)).toEqual([["pitch"], ["pitch"]]);
  });

  it("stops paginating once a page comes back under a full page", async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      labels: ["pitch"],
      body: `issue ${i}`,
      created_at: "2026-12-01T00:00:00Z",
    }));
    const fetchMock = mockFetch([
      fullPage,
      [{ labels: ["pitch"], body: "last", created_at: "2026-12-01T00:00:00Z" }],
    ]);

    const issues = await fetchPitchIssues(environment);
    expect(issues).toHaveLength(101);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats a null body as empty text rather than throwing", async () => {
    mockFetch([
      [{ labels: ["pitch"], body: null, created_at: "2026-12-07T10:00:00Z" }],
    ]);
    const issues = await fetchPitchIssues(environment);
    expect(issues[0]!.body).toBe("");
  });
});
