/**
 * Ticket #495: the laptop Foreman's pull-request maintenance (arm auto-merge, update stale
 * branches, ask for a fresh review, report a stall), run from GitHub Actions as a backup for
 * when Jack's laptop — where the real Foreman runs — is off.
 *
 * This is the edge: environment and GitHub's API in, GitHub mutated out. Every decision is
 * made by the pure, tested functions in `lib/pr-maintenance/pulls.ts` and
 * `lib/pr-maintenance/rereview.ts`, the same split `scripts/check-ingest-freshness.ts` uses and
 * for the same reason — nothing here can be wrong in a way `npm test` would not catch.
 *
 * The laptop Foreman and this workflow never talk to each other directly; they coordinate only
 * through GitHub labels, comments and pull request state (`fieldjw96/foreman/docs/DESIGN.md`).
 * That is also what makes running at the same time safe rather than merely survivable: both
 * sides re-read GitHub immediately before acting and decide from what they see there, so there
 * is no local state here that could disagree with the laptop's. The one genuine race is the gap
 * between reading a pull request's comments and posting to it — if both the laptop and this
 * workflow land in that gap at once, a `/review` or a stuck report could be posted twice. That
 * window is a few seconds out of up to fifteen minutes between ticks, and a duplicate comment
 * is a cosmetic nuisance, not an incorrect action: the review workflow treats `/review` as a
 * request, not a counter, and a doubled stuck report says the same true thing twice. Nothing
 * here is written locally for the next run to disagree with.
 *
 * Run by `.github/workflows/cloud-foreman-pr-maintenance.yml`, or by hand against any
 * repository:
 *
 *     GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name npm run pr-maintenance
 *
 * Exits non-zero only when the run itself could not be carried out, mirroring
 * `check-ingest-freshness.ts`. A pull request this run could not act on is logged and skipped
 * rather than failing the whole run, the same way foreman's own tick does not let one pull
 * request's error stop it from reaching the rest.
 */

import { z } from "zod";

import { parseEnv } from "../lib/env/parse-env";
import {
  classifyPullRequest,
  closesIssue,
  GATE_CHECK,
  GATE_LOGIN,
  latestGateVerdict,
  type OpenPullRequest,
} from "../lib/pr-maintenance/pulls";
import {
  lastReviewRequestAt,
  lastStuckReportAt,
  needsAutoMergeArming,
  needsBranchUpdate,
  needsReviewRequest,
  needsStuckReport,
  REVIEW_COMMAND,
  stuckReport,
  type PullComment,
} from "../lib/pr-maintenance/rereview";

/** The label foreman's own `tick.ts` sets before launching a Run and clears once it settles. */
const RUNNING_LABEL = "status:running";

const environmentSchema = z.object({
  /** The job token. `pull-requests: write` to arm, update and comment; `issues: write` to
   * read and comment on the Ticket; `contents: write` for `update-branch`. */
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/, {
    error: "must be owner/name, as GitHub Actions sets it",
  }),
  GITHUB_API_URL: z.url().default("https://api.github.com"),
});

type Environment = z.infer<typeof environmentSchema>;

async function callGitHub(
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

  // 202 Accepted (update-branch) carries a body; 204 No Content does not.
  const text = await response.text();
  return text === "" ? null : JSON.parse(text);
}

async function callGraphQL(
  environment: Environment,
  query: string,
  variables: Record<string, unknown>,
): Promise<unknown> {
  const body = (await callGitHub(environment, "/graphql", {
    method: "POST",
    body: JSON.stringify({ query, variables }),
  })) as { data?: unknown; errors?: { message: string }[] };

  if (body.errors !== undefined && body.errors.length > 0) {
    throw new Error(
      `GitHub GraphQL error: ${body.errors.map((e) => e.message).join("; ")}`,
    );
  }

  return body.data;
}

const checkContextSchema = z.union([
  z.object({
    __typename: z.literal("CheckRun"),
    name: z.string(),
    conclusion: z.string().nullable(),
    completedAt: z.string().nullable(),
  }),
  z.object({
    __typename: z.literal("StatusContext"),
    context: z.string(),
    state: z.string(),
    createdAt: z.string(),
  }),
]);

const pullRequestNodeSchema = z.object({
  id: z.string(),
  number: z.number(),
  headRefName: z.string(),
  body: z.string().nullable(),
  isDraft: z.boolean(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  mergeStateStatus: z.string(),
  autoMergeRequest: z.unknown().nullable(),
  commits: z.object({
    nodes: z.array(
      z.object({
        commit: z.object({
          committedDate: z.string(),
          statusCheckRollup: z
            .object({
              contexts: z.object({ nodes: z.array(checkContextSchema) }),
            })
            .nullable(),
        }),
      }),
    ),
  }),
  reviews: z.object({
    nodes: z.array(
      z.object({
        author: z.object({ login: z.string() }).nullable(),
        state: z.string(),
        submittedAt: z.string(),
      }),
    ),
  }),
});

const pullRequestsPageSchema = z.object({
  repository: z.object({
    pullRequests: z.object({
      pageInfo: z.object({
        hasNextPage: z.boolean(),
        endCursor: z.string().nullable(),
      }),
      nodes: z.array(pullRequestNodeSchema),
    }),
  }),
});

const PULL_REQUESTS_QUERY = `
  query($owner: String!, $name: String!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      pullRequests(states: OPEN, first: 20, after: $cursor, orderBy: {field: CREATED_AT, direction: ASC}) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          number
          headRefName
          body
          isDraft
          mergeable
          mergeStateStatus
          autoMergeRequest { enabledAt }
          commits(last: 1) {
            nodes {
              commit {
                committedDate
                statusCheckRollup {
                  contexts(first: 100) {
                    nodes {
                      __typename
                      ... on CheckRun { name conclusion completedAt }
                      ... on StatusContext { context state createdAt }
                    }
                  }
                }
              }
            }
          }
          reviews(last: 50) {
            nodes { author { login } state submittedAt }
          }
        }
      }
    }
  }
`;

export type FetchedPullRequest = OpenPullRequest & { id: string };

/** A context's conclusion, normalised across CheckRun and StatusContext. */
function contextFailed(context: z.infer<typeof checkContextSchema>): {
  name: string;
  failed: boolean;
  completedAt: string | null;
} {
  if (context.__typename === "CheckRun") {
    return {
      name: context.name,
      failed: context.conclusion === "FAILURE",
      completedAt: context.completedAt,
    };
  }
  return {
    name: context.context,
    failed: context.state === "FAILURE" || context.state === "ERROR",
    completedAt: context.createdAt,
  };
}

function toOpenPullRequest(
  repo: string,
  node: z.infer<typeof pullRequestNodeSchema>,
): FetchedPullRequest {
  const verdict = latestGateVerdict(node.reviews.nodes, GATE_LOGIN);
  const commit = node.commits.nodes[0];
  const contexts =
    commit?.commit.statusCheckRollup?.contexts.nodes.map(contextFailed) ?? [];

  return {
    id: node.id,
    repo,
    number: node.number,
    branch: node.headRefName,
    isDraft: node.isDraft,
    issue: closesIssue(node.body ?? ""),
    lastCommitAt: commit?.commit.committedDate ?? new Date(0).toISOString(),
    gateVerdict: verdict?.state ?? null,
    gateVerdictAt: verdict?.at ?? null,
    failedChecks: contexts.filter((c) => c.failed).map((c) => c.name),
    mergeable: node.mergeable,
    mergeState: node.mergeStateStatus,
    autoMergeArmed:
      node.autoMergeRequest !== null && node.autoMergeRequest !== undefined,
    gateCheckFailedAt:
      contexts.find((c) => c.name === GATE_CHECK && c.failed)?.completedAt ??
      null,
    gateCheckOnHead: contexts.some((c) => c.name === GATE_CHECK),
  };
}

/** Every open pull request on `repo`, paginated. Capped well above anything this repo has. */
export async function listOpenPullRequests(
  environment: Environment,
  repo: string,
): Promise<FetchedPullRequest[]> {
  const [owner, name] = repo.split("/") as [string, string];
  const out: FetchedPullRequest[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < 10; page += 1) {
    const data = pullRequestsPageSchema.parse(
      await callGraphQL(environment, PULL_REQUESTS_QUERY, {
        owner,
        name,
        cursor,
      }),
    );
    out.push(
      ...data.repository.pullRequests.nodes.map((node) =>
        toOpenPullRequest(repo, node),
      ),
    );

    if (!data.repository.pullRequests.pageInfo.hasNextPage) break;
    cursor = data.repository.pullRequests.pageInfo.endCursor;
  }

  return out;
}

const commentsSchema = z.array(
  z.object({ body: z.string(), created_at: z.string() }),
);

export async function pullComments(
  environment: Environment,
  repo: string,
  number: number,
): Promise<PullComment[]> {
  const raw = commentsSchema.parse(
    await callGitHub(
      environment,
      `/repos/${repo}/issues/${number}/comments?per_page=100`,
    ),
  );
  return raw.map((c) => ({ body: c.body, createdAt: c.created_at }));
}

export async function postComment(
  environment: Environment,
  repo: string,
  number: number,
  body: string,
): Promise<void> {
  await callGitHub(environment, `/repos/${repo}/issues/${number}/comments`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}

/**
 * Tells GitHub to merge once the rules are satisfied. Equivalent to foreman's
 * `gh pr merge <pr> --auto --merge`.
 */
export async function armAutoMerge(
  environment: Environment,
  pr: FetchedPullRequest,
): Promise<void> {
  await callGraphQL(
    environment,
    `mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: MERGE }) { clientMutationId } }`,
    { id: pr.id },
  );
}

/** Brings a pull request's branch up to date with its base. Equivalent to `gh pr update-branch`. */
export async function updateBranch(
  environment: Environment,
  repo: string,
  number: number,
): Promise<void> {
  await callGitHub(
    environment,
    `/repos/${repo}/pulls/${number}/update-branch`,
    {
      method: "PUT",
      body: JSON.stringify({}),
    },
  );
}

export async function requestReview(
  environment: Environment,
  repo: string,
  number: number,
): Promise<void> {
  await postComment(environment, repo, number, REVIEW_COMMAND);
}

export async function reportStuck(
  environment: Environment,
  repo: string,
  number: number,
  body: string,
): Promise<void> {
  await postComment(environment, repo, number, body);
}

const labelsSchema = z.object({
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
});

/**
 * Whether a Run is currently working this pull request's Ticket, read from the one durable
 * signal GitHub carries for it: the `status:running` label foreman's own `tick.ts` sets before
 * launching a Run and clears once the Run settles. This workflow has no local process list to
 * check — the backup coordinates with the laptop Foreman only through GitHub, which is the
 * whole point of it — so the Ticket's label stands in for `hasLiveRun`.
 */
export async function ticketIsRunning(
  environment: Environment,
  repo: string,
  issue: number,
): Promise<boolean> {
  const data = labelsSchema.parse(
    await callGitHub(environment, `/repos/${repo}/issues/${issue}`),
  );
  const names = data.labels.map((l) => (typeof l === "string" ? l : l.name));
  return names.includes(RUNNING_LABEL);
}

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

/**
 * One pull request's share of the maintenance. Exported so tests can exercise it without
 * GitHub. Arming, updating and the review/stuck follow-up are each wrapped separately, the
 * same granularity as foreman's own `tick.ts`: a pull request GitHub will not arm or update
 * yet must not stop this same pass from asking for a review or reporting a stall on it.
 */
export async function maintainPullRequest(
  environment: Environment,
  pr: FetchedPullRequest,
): Promise<void> {
  // A draft is a parked, incomplete Run (`lib/foreman/prompt.ts`), not a pull request anyone is
  // waiting on: arming auto-merge or nagging it with `/review` or a stuck report would all be
  // wrong, the same reason `review-catch-up.yml`'s own `isCatchUpCandidate` excludes one.
  if (pr.isDraft) {
    log(`  PR #${pr.number} is a draft, skipping`);
    return;
  }

  if (needsAutoMergeArming(pr)) {
    try {
      await armAutoMerge(environment, pr);
      log(`  armed auto-merge on PR #${pr.number}`);
    } catch (err) {
      log(`  could not arm PR #${pr.number}: ${(err as Error).message}`);
    }
  }

  if (needsBranchUpdate(pr.mergeState)) {
    try {
      await updateBranch(environment, pr.repo, pr.number);
      log(`  brought PR #${pr.number} up to date with its base`);
    } catch (err) {
      log(`  could not update PR #${pr.number}: ${(err as Error).message}`);
    }
  }

  if (classifyPullRequest(pr) !== "waiting") return;

  try {
    const comments = await pullComments(environment, pr.repo, pr.number);
    const askedAt = lastReviewRequestAt(comments);

    if (needsReviewRequest(pr, askedAt)) {
      await requestReview(environment, pr.repo, pr.number);
      log(`  asked for a fresh review on PR #${pr.number}`);
      return;
    }

    // pr.issue is never null here: every pull request this run considers closes a Ticket.
    const hasLiveRun =
      pr.issue !== null &&
      (await ticketIsRunning(environment, pr.repo, pr.issue));
    const reportedAt = lastStuckReportAt(comments);

    if (!needsStuckReport(pr, askedAt, reportedAt, hasLiveRun, new Date())) {
      return;
    }

    await reportStuck(
      environment,
      pr.repo,
      pr.number,
      stuckReport(pr, askedAt),
    );
    log(`  said PR #${pr.number} has stopped moving`);
  } catch (err) {
    log(`  could not follow up on PR #${pr.number}: ${(err as Error).message}`);
  }
}

async function main(): Promise<void> {
  const environment = parseEnv(
    environmentSchema,
    {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      ...(process.env.GITHUB_API_URL === undefined
        ? {}
        : { GITHUB_API_URL: process.env.GITHUB_API_URL }),
    },
    "The cloud Foreman PR maintenance workflow",
  );

  const all = await listOpenPullRequests(
    environment,
    environment.GITHUB_REPOSITORY,
  );
  // Only pull requests that close a Foreman Ticket. A hand-written pull request has no
  // Acceptance Criteria behind it and no Ticket to label, so it is left alone.
  const pulls = all.filter(
    (pr): pr is FetchedPullRequest & { issue: number } => pr.issue !== null,
  );

  log(`${all.length} open pull request(s), ${pulls.length} closing a Ticket`);

  // maintainPullRequest catches and logs its own steps' errors rather than throwing, the same
  // granularity as foreman's own tick, so one pull request GitHub will not yet act on cannot
  // stop this run from reaching the rest. This loop still isolates it defensively in case a
  // future change there forgets to.
  for (const pr of pulls) {
    try {
      await maintainPullRequest(environment, pr);
    } catch (err) {
      log(`  could not maintain PR #${pr.number}: ${(err as Error).message}`);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
