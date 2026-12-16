/**
 * Ticket #516: starts the review Gate for an open pull request whose head commit has no
 * `review` check.
 *
 * The Gate normally starts one of two ways: a `pull_request` event when the pull request is
 * opened, reopened or marked ready, or a `/review` comment. Neither covers the case this script
 * exists for. `synchronize` is deliberately absent from `claude-review.yml` (it cost 19 reviews
 * in a day), so a pull request that is pushed to after its review keeps a verdict on an older
 * commit and the new head carries no check at all. And a `/review` comment posted by a workflow
 * holding `GITHUB_TOKEN` starts nothing: GitHub does not raise new workflow runs from events
 * created with the job token, `workflow_dispatch` and `repository_dispatch` being the two
 * exceptions. Pull requests #512, #509, #506 and #507 were all green, approved and unmergeable
 * for exactly that reason, with two `/review` comments between them that started no run.
 *
 * So this dispatches instead of commenting. It is the I/O edge and nothing else: the
 * environment in, GitHub's API out, and a `workflow_dispatch` of `claude-review.yml`. Which
 * pull requests qualify is decided by a pure function tested offline in
 * `lib/review-catch-up/rule.ts` — the same split `scripts/check-ingest-freshness.ts` has with
 * `lib/ingest/freshness.ts`, and for the same reason: a rule that dispatches too eagerly would
 * spend a review on every open pull request every 15 minutes.
 *
 * Run by `.github/workflows/review-catch-up.yml`, or by hand against any repository:
 *
 *     GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name npm run review:catch-up
 *
 * To start one review by hand instead, which is what this automates:
 *
 *     gh workflow run claude-review.yml -f pull_request=<n>
 *
 * Exits non-zero only when the check itself could not be carried out. A GitHub API error fails
 * the step loudly rather than being treated as "nothing to dispatch": silence here is
 * indistinguishable from a healthy queue, and the whole point is to notice a pull request
 * nothing else is going to notice.
 */

import { z } from "zod";

import { parseEnv } from "../lib/env/parse-env";
import {
  allReviewChecksFailed,
  chooseCatchUpDispatches,
  describeDecision,
  isCatchUpCandidate,
  titleTargetsPullRequest,
  BASE_BRANCH,
  REVIEW_CHECK_NAME,
  REVIEW_WORKFLOW_FILE,
  type CatchUpPullRequest,
  type ReviewCheckOutcome,
} from "../lib/review-catch-up/rule";

const environmentSchema = z.object({
  /** The job token. `pull-requests: read`, `checks: read`, `actions: write` to dispatch. */
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/, {
    error: "must be owner/name, as GitHub Actions sets it",
  }),
  /** Set by Actions; defaulted so the script runs against github.com from a laptop too. */
  GITHUB_API_URL: z.url().default("https://api.github.com"),
});

type Environment = z.infer<typeof environmentSchema>;

/**
 * GitHub's API is external and therefore hostile in the sense CLAUDE.md means. A field that has
 * changed shape fails here, naming itself, rather than propagating `undefined` into a date and
 * making every head commit look ancient enough to review again.
 */
const pullRequestsSchema = z.array(
  z.object({
    number: z.number(),
    draft: z.boolean(),
    base: z.object({ ref: z.string().min(1) }),
    head: z.object({ sha: z.string().min(1) }),
  }),
);

const commitSchema = z.object({
  commit: z.object({
    committer: z.object({ date: z.iso.datetime({ offset: true }) }),
  }),
});

const checkRunsSchema = z.object({
  total_count: z.number(),
  check_runs: z.array(
    z.object({
      name: z.string(),
      /** `null` while queued or in progress; GitHub never omits the field outright. */
      conclusion: z.string().nullable().default(null),
      /**
       * Always present once a check run exists, even one posted already `completed`, which is
       * how `reviewCheckRunsOldestFirst` below puts same-named check runs in the order they
       * actually happened.
       */
      started_at: z.string().default(""),
    }),
  ),
});

const runsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      /** The workflow's name, or the resolved `run-name` where one is set. */
      name: z.string().nullable().optional(),
      /** The `run-name` where one is set, otherwise the event-specific title. */
      display_title: z.string().nullable().optional(),
    }),
  ),
});

/**
 * Ticket #523: enough of one `claude-review.yml` run to find the run behind a head's latest
 * failed `review` check, and the one job in it.
 */
const completedRunsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      conclusion: z.string().nullable(),
      name: z.string().nullable().optional(),
      display_title: z.string().nullable().optional(),
    }),
  ),
});

const jobsSchema = z.object({
  jobs: z.array(z.object({ id: z.number() })),
});

/**
 * The text `claude-code-action` throws when `checkHumanActor` refuses a run, verbatim from the
 * action's own source (`src/github/validation/actor.ts`) and from the job log evidence Ticket
 * #523 was filed with: "Workflow initiated by non-human actor: github-actions (type: Bot).".
 * Matched against the job's raw log rather than the check run's output, because the Gate's
 * "Post a check on the pull request's head commit" step (deliberately unchanged by this file,
 * see Ticket #523's Acceptance Criteria) posts the same generic summary whatever the failure.
 */
const ACTOR_REFUSAL_LOG_MARKER = "Workflow initiated by non-human actor";

/** The statuses that mean "a review is already on its way and must not be started twice". */
const ACTIVE_RUN_STATUSES = ["queued", "in_progress"] as const;

/** A page size that covers this repository comfortably, with pagination behind it regardless. */
const PER_PAGE = 100;

/** A bound on pagination, so a wrong answer from GitHub cannot become an endless loop. */
const MAX_PAGES = 5;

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
    // The token is never in the message: the route and the status are what say what went wrong.
    throw new Error(
      `GitHub returned ${response.status} for ${init.method ?? "GET"} ${route}: ` +
        `${(await response.text()).slice(0, 400)}`,
    );
  }

  // A dispatch answers 204 with an empty body, which `json()` cannot parse.
  if (response.status === 204) {
    return null;
  }

  return response.json();
}

/** Every open pull request, listed oldest first so a long queue is paged through in order. */
export async function fetchOpenPullRequests(
  environment: Environment,
): Promise<z.infer<typeof pullRequestsSchema>> {
  const pullRequests: z.infer<typeof pullRequestsSchema> = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = pullRequestsSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/pulls` +
          `?state=open&sort=created&direction=asc&per_page=${PER_PAGE}&page=${page}`,
      ),
    );

    pullRequests.push(...listed);

    if (listed.length < PER_PAGE) {
      break;
    }
  }

  return pullRequests;
}

/**
 * The head commit's committer date — when the commit landed on the branch, not when it was
 * written. A rebased or amended commit keeps its author date, which would make a head pushed
 * seconds ago look hours old and get a second review immediately.
 */
export async function fetchHeadCommittedAt(
  environment: Environment,
  sha: string,
): Promise<Date> {
  const commit = commitSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/commits/${encodeURIComponent(sha)}`,
    ),
  );

  return new Date(commit.commit.committer.date);
}

/**
 * Every check run on one commit, of any status or conclusion.
 *
 * `filter=all` rather than the default `latest`: the question is whether a `review` check exists
 * at all, and a head that already carries one must not be reviewed again whether that check
 * passed, failed or is still running.
 */
export async function fetchCheckRuns(
  environment: Environment,
  sha: string,
): Promise<z.infer<typeof checkRunsSchema>["check_runs"]> {
  const runs: z.infer<typeof checkRunsSchema>["check_runs"] = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const listed = checkRunsSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/commits/${encodeURIComponent(sha)}/check-runs` +
          `?filter=all&per_page=${PER_PAGE}&page=${page}`,
      ),
    );

    runs.push(...listed.check_runs);

    if (runs.length >= listed.total_count || listed.check_runs.length === 0) {
      break;
    }
  }

  return runs;
}

/** The names of every check run on one commit, of any status or conclusion. */
export async function fetchCheckRunNames(
  environment: Environment,
  sha: string,
): Promise<string[]> {
  return (await fetchCheckRuns(environment, sha)).map((run) => run.name);
}

/** Every `review` check run on one commit, oldest first — what `chooseCatchUpDispatches` reads. */
function reviewCheckRunsOldestFirst(
  checkRuns: z.infer<typeof checkRunsSchema>["check_runs"],
): ReviewCheckOutcome[] {
  return checkRuns
    .filter((run) => run.name === REVIEW_CHECK_NAME)
    .sort((a, b) => a.started_at.localeCompare(b.started_at))
    .map((run) => ({ conclusion: run.conclusion }));
}

/**
 * Whether the most recently completed `claude-review.yml` run for this pull request failed
 * because `claude-code-action` refused its actor, read from that run's own job log rather than
 * from the check run it posted — the generic check summary cannot tell this apart from any other
 * failure. Only called when `allReviewChecksFailed` already holds, so this is skipped entirely
 * for the common case of a passing, running, or never-attempted review.
 *
 * `actions: write`, which `review-catch-up.yml` already holds to dispatch `claude-review.yml`,
 * includes the read access every call here needs: listing runs, listing a run's jobs, and
 * downloading one job's log. No new permission.
 */
export async function wasLatestReviewRunRefusedForActor(
  environment: Environment,
  pullRequest: number,
): Promise<boolean> {
  const runs = completedRunsSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/actions/workflows/${REVIEW_WORKFLOW_FILE}/runs` +
        `?status=completed&per_page=${PER_PAGE}`,
    ),
  );

  // GitHub lists runs newest first, so the first one matching this pull request's run-name is
  // the one behind its most recent review check, whatever that run's own conclusion was. Only
  // if that specific run failed (a cancellation is never a bot-dispatch refusal — the refusal
  // is a thrown error, which always concludes a run `failure`) is it worth reading its log.
  const latestMatchingRun = runs.workflow_runs.find((run) =>
    titleTargetsPullRequest(run.display_title ?? run.name ?? "", pullRequest),
  );

  if (
    latestMatchingRun === undefined ||
    latestMatchingRun.conclusion !== "failure"
  ) {
    return false;
  }

  const jobs = jobsSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/actions/runs/${latestMatchingRun.id}/jobs`,
    ),
  );
  const job = jobs.jobs[0];

  if (job === undefined) {
    return false;
  }

  const log = await fetchJobLogText(environment, job.id);

  return log.includes(ACTOR_REFUSAL_LOG_MARKER);
}

/**
 * One job's raw log text. Unlike every other request this script makes, the response is plain
 * text, not JSON, so it bypasses `callGitHub` entirely.
 *
 * A non-OK response — the log has expired, or the job was never found — is read as "not a bot
 * refusal" rather than failing the pass: the safe default when this is unknown is the one the
 * rule already applies to a failure for any other reason, which is to leave the pull request
 * alone rather than retry it.
 */
async function fetchJobLogText(
  environment: Environment,
  jobId: number,
): Promise<string> {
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

  if (!response.ok) {
    return "";
  }

  return response.text();
}

/**
 * The titles of every queued or in-progress run of the Gate.
 *
 * Both `name` and `display_title` are collected: GitHub reports a workflow's `run-name` through
 * one or the other depending on the endpoint and the event, and reading only one would make a
 * review that is already queued invisible — which would dispatch a second one every 15 minutes
 * until the first finished.
 */
export async function fetchActiveReviewRunTitles(
  environment: Environment,
): Promise<string[]> {
  const titles: string[] = [];

  for (const status of ACTIVE_RUN_STATUSES) {
    const runs = runsSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/actions/workflows/${REVIEW_WORKFLOW_FILE}/runs` +
          `?status=${status}&per_page=${PER_PAGE}`,
      ),
    );

    for (const run of runs.workflow_runs) {
      for (const title of [run.name, run.display_title]) {
        if (title !== null && title !== undefined && title !== "") {
          titles.push(title);
        }
      }
    }
  }

  return titles;
}

/**
 * Starts the Gate for one pull request.
 *
 * `workflow_dispatch` on `main`, because the workflow file dispatched is read from the ref it is
 * dispatched on, and `main` holds the copy `claude-code-action` will accept. The input is the
 * pull request number as a string: `workflow_dispatch` inputs are strings, and
 * `claude-review.yml` checks out `refs/pull/<n>/head` from it.
 */
export async function dispatchReview(
  environment: Environment,
  pullRequest: number,
): Promise<void> {
  await callGitHub(
    environment,
    `/repos/${environment.GITHUB_REPOSITORY}/actions/workflows/${REVIEW_WORKFLOW_FILE}/dispatches`,
    {
      method: "POST",
      body: JSON.stringify({
        ref: BASE_BRANCH,
        inputs: { pull_request: String(pullRequest) },
      }),
    },
  );
}

/**
 * One pass: find the open pull requests missing a review, and dispatch for the ones the rule
 * chooses. Returns the pull request numbers dispatched for, so a test can assert the pass as a
 * whole rather than only its parts.
 */
export async function catchUp(
  environment: Environment,
  now: Date,
): Promise<number[]> {
  const open = await fetchOpenPullRequests(environment);
  const candidates = open.filter((pullRequest) =>
    isCatchUpCandidate({
      draft: pullRequest.draft,
      baseRef: pullRequest.base.ref,
    }),
  );

  console.log(
    `${open.length} open pull request(s), ${candidates.length} of them non-draft into ${BASE_BRANCH}.`,
  );

  // Only for the candidates: a draft or a pull request into another branch is never dispatched
  // for, so fetching its commit and its checks would be two API calls spent to learn nothing.
  const pullRequests: CatchUpPullRequest[] = [];

  for (const pullRequest of candidates) {
    const sha = pullRequest.head.sha;
    const checkRuns = await fetchCheckRuns(environment, sha);
    const reviewCheckRuns = reviewCheckRunsOldestFirst(checkRuns);

    // The job-log lookup behind this is the one costly call in this script, so it is made only
    // when it could possibly matter: a head whose review check(s) have not all failed or
    // cancelled is never a bot-refusal retry candidate regardless of what this returns.
    const latestReviewCheckFailedForActorRefusal = allReviewChecksFailed(
      reviewCheckRuns,
    )
      ? await wasLatestReviewRunRefusedForActor(environment, pullRequest.number)
      : false;

    pullRequests.push({
      number: pullRequest.number,
      draft: pullRequest.draft,
      baseRef: pullRequest.base.ref,
      headSha: sha,
      headCommittedAt: await fetchHeadCommittedAt(environment, sha),
      checkRunNames: checkRuns.map((run) => run.name),
      reviewCheckRuns,
      latestReviewCheckFailedForActorRefusal,
    });
  }

  const activeReviewRunTitles =
    pullRequests.length === 0
      ? []
      : await fetchActiveReviewRunTitles(environment);

  const plan = chooseCatchUpDispatches({
    pullRequests,
    activeReviewRunTitles,
    now,
  });

  for (const decision of plan.decisions) {
    console.log(`- ${describeDecision(decision)}`);
  }

  for (const pullRequest of plan.dispatch) {
    await dispatchReview(environment, pullRequest);
    console.log(`Dispatched a review for #${pullRequest}.`);
  }

  console.log(
    plan.dispatch.length === 0
      ? "No pull request needed a review started."
      : `Started ${plan.dispatch.length} review(s).`,
  );

  return plan.dispatch;
}

async function main(): Promise<void> {
  // `parseEnv` rather than a bare `parse`: it reports the variable's name and what is wrong with
  // it and never its value, and one of these is a token.
  const environment = parseEnv(
    environmentSchema,
    {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      ...(process.env.GITHUB_API_URL === undefined
        ? {}
        : { GITHUB_API_URL: process.env.GITHUB_API_URL }),
    },
    "The review catch-up",
  );

  await catchUp(environment, new Date());
}

/**
 * Every other script here calls `main()` on import, which costs them nothing. This one starts
 * workflow runs, and `scripts/review-catch-up.test.ts` imports it to mock `fetch`: a laptop or a
 * Run shell that happened to hold `GITHUB_TOKEN` would otherwise dispatch real reviews from
 * `npm run test`. Vitest sets `VITEST` in every worker and nothing else does, so the suite can
 * import this module without running it, while `npm run review:catch-up` still runs it.
 */
if (process.env.VITEST === undefined) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
