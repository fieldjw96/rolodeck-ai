/**
 * Ticket #530: `.github/workflows/cloud-foreman-stale-claim.yml`'s own script.
 *
 * The laptop Foreman claims a Ticket by putting `status:running` on it and nothing else — no
 * heartbeat, no lock file anywhere on GitHub. If the laptop goes offline before it pushes a
 * branch, that label is the only trace left, and neither host ever picks the Ticket back up: the
 * laptop reads its own in-memory list of live Runs, which forgets the Ticket the moment the
 * process exits, and the cloud build backup only claims `status:ready` Tickets. This script is
 * the fix: on a schedule, it finds every `status:running` Ticket the laptop claimed and nothing
 * has touched since, and returns it to `status:ready`.
 *
 * The decision is `staleClaimVerdict` in `lib/foreman/stale-claim.ts`, orchestrated by
 * `recoverStaleClaims` in `lib/foreman/stale-claim-recovery.ts`, both unit-tested against a fake
 * `Host`. This file is only the edge: it reaches GitHub with a plain `fetch` and the job's own
 * `GITHUB_TOKEN`, the same shape `scripts/review-catch-up.ts` and `scripts/deploy-catch-up.ts`
 * already use for a companion workflow that holds no secret of its own.
 *
 *     GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name npm run foreman:stale-claim
 *     DRY_RUN=true GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name npm run foreman:stale-claim
 */

import { appendFileSync } from "node:fs";

import { z } from "zod";

import { parseEnv } from "../lib/env/parse-env";
import { STATUS, type Status } from "../lib/foreman/labels";
import {
  recoverStaleClaims,
  type StaleClaimHost,
} from "../lib/foreman/stale-claim-recovery";
import type {
  ClaimEvent,
  CloudBuildActivity,
} from "../lib/foreman/stale-claim";

const environmentSchema = z.object({
  /** The job token: `issues: write`, `pull-requests: read`, `actions: read`. No other secret. */
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/, {
    error: "must be owner/name, as GitHub Actions sets it",
  }),
  GITHUB_API_URL: z.url().default("https://api.github.com"),
  /** `workflow_dispatch`'s `dry_run` input. Unset (a scheduled run) means `false`. */
  DRY_RUN: z
    .string()
    .optional()
    .transform((value) => value === "true"),
});

type Environment = z.infer<typeof environmentSchema>;

const CLOUD_BUILD_WORKFLOW_FILE = "cloud-foreman-build.yml";
const PER_PAGE = 100;
/** A bound on pagination, so a wrong answer from GitHub cannot become an endless loop. */
const MAX_PAGES = 20;

/**
 * Every `gh`-less call this script makes, the way `scripts/review-catch-up.ts` makes its own: a
 * plain `fetch` against the REST or GraphQL API, with the job token.
 */
export async function callGitHub(
  environment: Environment,
  route: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await fetch(`${environment.GITHUB_API_URL}${route}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${environment.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      ...(init.body === undefined
        ? {}
        : { "content-type": "application/json" }),
      ...init.headers,
    },
  });

  if (!response.ok) {
    throw new Error(
      `GitHub returned ${response.status} for ${init.method ?? "GET"} ${route}: ` +
        `${(await response.text()).slice(0, 400)}`,
    );
  }

  if (response.status === 204) {
    return null;
  }

  return response.json();
}

const labelSchema = z.union([z.string(), z.object({ name: z.string() })]);

function labelNames(labels: z.infer<typeof labelSchema>[]): string[] {
  return labels.map((label) =>
    typeof label === "string" ? label : label.name,
  );
}

const runningTicketsSchema = z.array(
  z.object({
    number: z.number(),
    labels: z.array(labelSchema),
    // The issues endpoint also lists pull requests; a label search should never return one, but
    // this is read rather than assumed.
    pull_request: z.unknown().optional(),
  }),
);

/** Every open issue currently labelled `status:running`, regardless of lane. */
export async function fetchRunningTickets(
  environment: Environment,
): Promise<{ number: number; labels: string[] }[]> {
  const tickets: { number: number; labels: string[] }[] = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = runningTicketsSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/issues` +
          `?labels=${encodeURIComponent(STATUS.running)}&state=open&per_page=${PER_PAGE}&page=${page}`,
      ),
    );

    for (const issue of listed) {
      if (issue.pull_request !== undefined) continue;
      tickets.push({ number: issue.number, labels: labelNames(issue.labels) });
    }

    if (listed.length < PER_PAGE) break;
  }

  return tickets;
}

const timelineSchema = z.array(
  z.object({
    event: z.string(),
    label: z.object({ name: z.string() }).nullish(),
    created_at: z.string().nullish(),
    actor: z.object({ login: z.string() }).nullish(),
  }),
);

/**
 * The newest `labeled` event that put `status:running` on this issue, or `null` if none. Scraped
 * data is hostile: a `labeled` event missing its actor or its time fails loudly rather than
 * silently picking the wrong claim.
 */
export async function fetchClaimEvent(
  environment: Environment,
  issue: number,
): Promise<ClaimEvent | null> {
  let newest: ClaimEvent | null = null;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = timelineSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/issues/${issue}/timeline` +
          `?per_page=${PER_PAGE}&page=${page}`,
      ),
    );

    for (const entry of listed) {
      if (entry.event !== "labeled" || entry.label?.name !== STATUS.running) {
        continue;
      }
      if (entry.created_at == null || entry.actor == null) {
        throw new Error(
          `a labeled ${STATUS.running} event on issue #${issue} has no ` +
            `${entry.created_at == null ? "created_at" : "actor"}`,
        );
      }
      const at = new Date(entry.created_at);
      if (newest === null || at.getTime() > newest.at.getTime()) {
        newest = { actor: entry.actor.login, at };
      }
    }

    if (listed.length < PER_PAGE) break;
  }

  return newest;
}

const commentsSchema = z.array(z.object({ created_at: z.string() }));

/** The newest comment on this issue, or `null` if it has none. */
export async function fetchNewestCommentAt(
  environment: Environment,
  issue: number,
): Promise<Date | null> {
  let newest: Date | null = null;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = commentsSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/issues/${issue}/comments` +
          `?per_page=${PER_PAGE}&page=${page}`,
      ),
    );

    for (const entry of listed) {
      const at = new Date(entry.created_at);
      if (newest === null || at.getTime() > newest.getTime()) newest = at;
    }

    if (listed.length < PER_PAGE) break;
  }

  return newest;
}

const matchingRefsSchema = z.array(
  z.object({ ref: z.string(), object: z.object({ sha: z.string() }) }),
);

const commitSchema = z.object({
  commit: z.object({ committer: z.object({ date: z.string() }) }),
});

/**
 * When `branch` was last pushed, or `null` if the remote has no such branch. Exact ref match, the
 * way `branchTip` in `lib/foreman/gh.ts` reads it: `heads/ticket/52` must not match `ticket/527`.
 */
export async function fetchBranchTip(
  environment: Environment,
  branch: string,
): Promise<Date | null> {
  const refs = matchingRefsSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/git/matching-refs/heads/${branch}`,
    ),
  );
  const exact = refs.find((ref) => ref.ref === `refs/heads/${branch}`);
  if (exact === undefined) return null;

  const commit = commitSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/commits/${exact.object.sha}`,
    ),
  );
  return new Date(commit.commit.committer.date);
}

export type OpenPullRequestInfo = {
  number: number;
  headRefName: string;
  closesTickets: number[];
};

const graphqlPullRequestsSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequests: z.object({
        nodes: z.array(
          z.object({
            number: z.number(),
            headRefName: z.string(),
            closingIssuesReferences: z.object({
              nodes: z.array(z.object({ number: z.number() })),
            }),
          }),
        ),
        pageInfo: z.object({
          hasNextPage: z.boolean(),
          endCursor: z.string().nullable(),
        }),
      }),
    }),
  }),
});

/**
 * Every open pull request's head branch and the Tickets it closes, in one GraphQL query rather
 * than one REST call per Ticket this pass looks at: `closingIssuesReferences` (`closesIssue`'s
 * closing keywords) has no REST equivalent at all.
 */
export async function fetchOpenPullRequests(
  environment: Environment,
): Promise<OpenPullRequestInfo[]> {
  const [owner, name] = environment.GITHUB_REPOSITORY.split("/") as [
    string,
    string,
  ];
  const pullRequests: OpenPullRequestInfo[] = [];
  let cursor: string | null = null;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const result = graphqlPullRequestsSchema.parse(
      await callGitHub(environment, "/graphql", {
        method: "POST",
        body: JSON.stringify({
          query: `
            query($owner: String!, $name: String!, $cursor: String) {
              repository(owner: $owner, name: $name) {
                pullRequests(states: OPEN, first: 100, after: $cursor) {
                  nodes {
                    number
                    headRefName
                    closingIssuesReferences(first: 20) { nodes { number } }
                  }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }`,
          variables: { owner, name, cursor },
        }),
      }),
    );

    const page_ = result.data.repository.pullRequests;
    for (const node of page_.nodes) {
      pullRequests.push({
        number: node.number,
        headRefName: node.headRefName,
        closesTickets: node.closingIssuesReferences.nodes.map((n) => n.number),
      });
    }

    if (!page_.pageInfo.hasNextPage) break;
    cursor = page_.pageInfo.endCursor;
  }

  return pullRequests;
}

const runsSchema = z.object({
  workflow_runs: z.array(z.object({ id: z.number() })),
});

const jobsSchema = z.object({ jobs: z.array(z.object({ id: z.number() })) });

/** The text `pick` logs when it claims a Ticket, from `scripts/cloud-foreman-build.ts`. */
const CLAIMED_LOG_PATTERN = /Claimed #(\d+) \(/;
/** The text `pick` logs when there is nothing to build. */
const BUILT_NOTHING_MARKER = "Building nothing:";

/**
 * One job's raw log text, or `null` if it cannot be read. Unlike every other request this script
 * makes, this response is plain text.
 *
 * `null` rather than an empty string on failure: GitHub answers an in-progress job's logs with a
 * 404 far more often than not — the log is only reliably served once the job completes — and that
 * must read as "cannot be confirmed" here, the opposite of the safe default
 * `wasLatestReviewRunRefusedForActor` in `scripts/review-catch-up.ts` uses for the same 404,
 * because what is at stake on this path is whether to leave a Ticket alone, not whether to retry
 * a review.
 */
async function fetchJobLogText(
  environment: Environment,
  jobId: number,
): Promise<string | null> {
  const response = await fetch(
    `${environment.GITHUB_API_URL}/repos/${environment.GITHUB_REPOSITORY}/actions/jobs/${jobId}/logs`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${environment.GITHUB_TOKEN}`,
        "x-github-api-version": "2022-11-28",
      },
    },
  );
  return response.ok ? await response.text() : null;
}

export type CloudBuildStatus =
  | { state: "clear" }
  | { state: "unknown" }
  | { state: "building"; ticket: number };

/**
 * What `Cloud Foreman - build` is doing right now, read once per pass and shared by every
 * Ticket's decision (`cloudBuildActivityFor` narrows it per Ticket).
 *
 * A queued run is always `"unknown"`: nothing has been claimed yet, so it could be about to claim
 * any Ticket this pass is looking at. An `in_progress` run is read from its job's log, which is
 * usually unavailable while the job is still running — also `"unknown"` — and only `"clear"` or
 * naming a Ticket once the log actually says so.
 */
export async function fetchCloudBuildStatus(
  environment: Environment,
): Promise<CloudBuildStatus> {
  const queued = runsSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/actions/workflows/${CLOUD_BUILD_WORKFLOW_FILE}/runs` +
        `?status=queued&per_page=${PER_PAGE}`,
    ),
  );
  if (queued.workflow_runs.length > 0) {
    return { state: "unknown" };
  }

  const inProgress = runsSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/actions/workflows/${CLOUD_BUILD_WORKFLOW_FILE}/runs` +
        `?status=in_progress&per_page=${PER_PAGE}`,
    ),
  );
  if (inProgress.workflow_runs.length === 0) {
    return { state: "clear" };
  }

  for (const run of inProgress.workflow_runs) {
    const jobs = jobsSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/actions/runs/${run.id}/jobs`,
      ),
    );
    const job = jobs.jobs[0];
    if (job === undefined) return { state: "unknown" };

    const log = await fetchJobLogText(environment, job.id);
    if (log === null) return { state: "unknown" };

    const match = CLAIMED_LOG_PATTERN.exec(log);
    if (match) return { state: "building", ticket: Number(match[1]) };
    if (!log.includes(BUILT_NOTHING_MARKER)) return { state: "unknown" };
  }

  return { state: "clear" };
}

function cloudBuildActivityFor(
  status: CloudBuildStatus,
  ticketNumber: number,
): CloudBuildActivity {
  if (status.state === "unknown") return "unknown";
  if (status.state === "building" && status.ticket === ticketNumber) {
    return "building-this-ticket";
  }
  return "clear";
}

const issueLabelsSchema = z.object({
  labels: z.array(z.object({ name: z.string() })),
});

/** The issue's labels, read fresh. Used for the re-read before writing, and nothing else. */
export async function fetchLabelsOf(
  environment: Environment,
  issue: number,
): Promise<string[]> {
  const view = issueLabelsSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/issues/${issue}`,
    ),
  );
  return view.labels.map((label) => label.name);
}

async function removeLabel(
  environment: Environment,
  issue: number,
  label: string,
): Promise<void> {
  try {
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/issues/${issue}/labels/${encodeURIComponent(label)}`,
      { method: "DELETE" },
    );
  } catch (error) {
    // 404 means the issue never carried this label, which is not worth failing the pass over —
    // `ALL_STATUSES` is always passed as `remove`, whether or not the Ticket holds every one.
    if (
      error instanceof Error &&
      error.message.startsWith("GitHub returned 404")
    ) {
      return;
    }
    throw error;
  }
}

export async function setStatus(
  environment: Environment,
  issue: number,
  add: Status,
  remove: Status[],
): Promise<void> {
  await callGitHub(
    environment,
    `/repos/${environment.GITHUB_REPOSITORY}/issues/${issue}/labels`,
    { method: "POST", body: JSON.stringify({ labels: [add] }) },
  );
  for (const label of remove.filter((candidate) => candidate !== add)) {
    await removeLabel(environment, issue, label);
  }
}

export async function postComment(
  environment: Environment,
  issue: number,
  body: string,
): Promise<void> {
  await callGitHub(
    environment,
    `/repos/${environment.GITHUB_REPOSITORY}/issues/${issue}/comments`,
    { method: "POST", body: JSON.stringify({ body }) },
  );
}

/** The real `StaleClaimHost`: this script's whole conversation with GitHub. */
export function githubHost(
  environment: Environment,
  log: (message: string) => void,
): StaleClaimHost {
  // Cached for the life of one pass: every Ticket this pass looks at shares the same open pull
  // requests and the same cloud build status, so fetching either twice would only cost calls for
  // no new information.
  let pullRequests: OpenPullRequestInfo[] | null = null;
  let cloudBuildStatus: CloudBuildStatus | null = null;

  return {
    now: () => new Date(),
    log,
    listRunningTickets: () => fetchRunningTickets(environment),
    claimEvent: (issue) => fetchClaimEvent(environment, issue),
    newestCommentAt: (issue) => fetchNewestCommentAt(environment, issue),
    branchTip: (branch) => fetchBranchTip(environment, branch),
    openPullRequestOnBranch: async (branch) => {
      pullRequests ??= await fetchOpenPullRequests(environment);
      return pullRequests.some((pr) => pr.headRefName === branch);
    },
    openPullRequestClosesTicket: async (issue) => {
      pullRequests ??= await fetchOpenPullRequests(environment);
      return pullRequests.some((pr) => pr.closesTickets.includes(issue));
    },
    cloudBuildActivity: async (issue) => {
      cloudBuildStatus ??= await fetchCloudBuildStatus(environment);
      return cloudBuildActivityFor(cloudBuildStatus, issue);
    },
    labelsOf: (issue) => fetchLabelsOf(environment, issue),
    setStatus: (issue, add, remove) =>
      setStatus(environment, issue, add, remove),
    comment: (issue, body) => postComment(environment, issue, body),
  };
}

function summaryLine(outcome: {
  number: number;
  decision: string;
  reason: string;
}): string {
  const verb =
    outcome.decision === "returned"
      ? `returned to \`${STATUS.ready}\``
      : outcome.decision === "would-return"
        ? `would be returned to \`${STATUS.ready}\` (dry_run)`
        : "left alone";
  return `- #${outcome.number}: ${verb} — ${outcome.reason}`;
}

function writeSummary(
  outcomes: { number: number; decision: string; reason: string }[],
  dryRun: boolean,
): void {
  const lines = [
    "### Stale laptop claims",
    "",
    dryRun ? "_dry_run: nothing below was actually written._" : "",
    outcomes.length === 0
      ? `No open Ticket currently carries \`${STATUS.running}\`.`
      : `Looked at ${outcomes.length} \`${STATUS.running}\` Ticket(s):`,
    "",
    ...outcomes.map(summaryLine),
    "",
  ].filter((line, index, all) => line !== "" || all[index - 1] !== "");

  const text = `${lines.join("\n")}\n`;
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path === undefined || path.trim() === "") {
    process.stdout.write(text);
    return;
  }
  appendFileSync(path, text);
}

async function main(): Promise<void> {
  const environment = parseEnv(
    environmentSchema,
    process.env,
    "the cloud stale-claim recovery",
  );
  const host = githubHost(environment, (message) => console.log(message));

  console.log(
    environment.DRY_RUN
      ? "dry_run: deciding and reporting, writing nothing."
      : "Returning any stale laptop claim to status:ready.",
  );

  const outcomes = await recoverStaleClaims(host, {
    dryRun: environment.DRY_RUN,
  });

  console.log(
    outcomes.length === 0
      ? `No open Ticket currently carries ${STATUS.running}.`
      : `Looked at ${outcomes.length} ${STATUS.running} Ticket(s).`,
  );
  writeSummary(outcomes, environment.DRY_RUN);
}

/**
 * Guarded the way `scripts/review-catch-up.ts` guards its own `main()`: this writes real comments
 * and labels, and `npm run test` must not do that just because a worker happens to hold a token.
 * Vitest sets `VITEST` in every worker and nothing else does.
 */
if (process.env.VITEST === undefined) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
