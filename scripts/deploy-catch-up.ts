/**
 * Starts a Deploy run for a tip of `main` whose merge started none.
 *
 * Ticket #515. `deploy.yml` runs on every push to `main`, which covers a merge a person makes.
 * It does not cover a pull request that auto-merges: that merge is made by `github-actions[bot]`
 * with a workflow's own `GITHUB_TOKEN`, and GitHub deliberately starts no workflow run from an
 * event created with that token, so no push run exists to deploy it. Nothing is red; production
 * simply stops moving. PR #513 merged at 2026-12-10T22:02:01Z and the newest Deploy run was
 * still the push run from 21:40:26Z.
 *
 * `workflow_dispatch` and `repository_dispatch` are the two exceptions to that rule, which is
 * what makes this fixable with the job token alone — no personal access token, no GitHub App and
 * no machine account (ADR 0017 rejected that option in September, and ADR 0036 keeps it
 * rejected). `deploy.yml` has had a `workflow_dispatch` trigger since Ticket #489.
 *
 * This file is the edge: environment in, GitHub's API out, and at most one dispatch. Whether to
 * dispatch at all is decided by a pure function tested offline (`lib/deploy-catch-up/decision.ts`),
 * which is why `.github/workflows/deploy-catch-up.yml` is four steps of YAML rather than a shell
 * script nobody can test. A wrong rule here deploys production, or quietly stops deploying it.
 *
 * Run by `.github/workflows/deploy-catch-up.yml`, or by hand against any repository:
 *
 *     GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name npm run deploy:catch-up
 *
 * Exits non-zero only when the check itself could not be carried out — an unreadable response,
 * a refused request, a shape GitHub has changed. A failure never dispatches: the decision is
 * taken on evidence or not at all. Deciding not to dispatch is the ordinary outcome and is not
 * a failure of this run.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  decideCatchUp,
  type CatchUpDecision,
  type DeployRun,
} from "../lib/deploy-catch-up/decision";
import { parseEnv } from "../lib/env/parse-env";

/**
 * The one workflow this may start, and the one ref it may start it against, each named once.
 *
 * Both are constants rather than inputs on purpose. A catch-up that could deploy another ref
 * would be a way around the `main`-only guards `deploy.yml` and the `production` environment
 * hold, and `scripts/deploy-catch-up.test.ts` asserts that no other `ref` is ever sent.
 */
export const DEPLOY_WORKFLOW_FILE = "deploy.yml";
export const DEPLOY_REF = "main";

const environmentSchema = z.object({
  /** The job token. `actions: write` to list Deploy runs and to dispatch one. */
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/, {
    error: "must be owner/name, as GitHub Actions sets it",
  }),
  /** Set by Actions; defaulted so the script runs against github.com from a laptop too. */
  GITHUB_API_URL: z.url().default("https://api.github.com"),
});

export type Environment = z.infer<typeof environmentSchema>;

/**
 * GitHub's API is external and therefore hostile in the sense CLAUDE.md means. A field that has
 * changed shape must fail here, naming itself, rather than propagate `undefined` into a date and
 * make a freshly merged commit look hours overdue — this script's mistakes are deploys.
 *
 * `branches/{branch}` rather than `commits/{ref}`: it can only name a branch, so a tag called
 * `main` cannot be mistaken for the branch, and it carries the committer date already.
 */
const branchSchema = z.object({
  name: z.string().min(1),
  commit: z.object({
    sha: z.string().regex(/^[0-9a-f]{40}$/i, {
      error: "must be a full 40-character commit SHA",
    }),
    commit: z.object({
      committer: z.object({
        /** Offsets as well as `Z`: git dates carry an offset and GitHub passes it through. */
        date: z.iso.datetime({ offset: true }),
      }),
    }),
  }),
});

const runsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      head_sha: z.string().min(1),
      /** Nullable rather than required: the rule reads neither, only the log line does. */
      status: z.string().nullable().optional(),
      conclusion: z.string().nullable().optional(),
      event: z.string().nullable().optional(),
    }),
  ),
});

/**
 * One request to GitHub, with the token in a header and never in a URL or a message.
 *
 * Returns the `Response` rather than parsed JSON, because the dispatch endpoint answers `204` with
 * an empty body and calling `.json()` on that throws. `getJson` is the parsing wrapper.
 */
export async function callGitHub(
  environment: Environment,
  route: string,
  init: RequestInit = {},
): Promise<Response> {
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

  return response;
}

async function getJson(
  environment: Environment,
  route: string,
): Promise<unknown> {
  return (await callGitHub(environment, route)).json();
}

export type MainTip = {
  sha: string;
  committedAt: Date;
};

/** The commit `main` points at now, and when it was committed. */
export async function fetchMainTip(
  environment: Environment,
): Promise<MainTip> {
  const branch = branchSchema.parse(
    await getJson(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/branches/${DEPLOY_REF}`,
    ),
  );

  return {
    sha: branch.commit.sha,
    committedAt: new Date(branch.commit.commit.committer.date),
  };
}

/**
 * Every run of `deploy.yml` GitHub lists for one commit.
 *
 * Unfiltered by status and conclusion deliberately. A failed or cancelled deploy counts as a run,
 * so this must see it: re-running a deploy that failed is a person's decision, as
 * `docs/deploying.md` says, and a catch-up that filtered for successes would quietly overrule it.
 */
export async function fetchDeployRuns(
  environment: Environment,
  headSha: string,
): Promise<DeployRun[]> {
  const runs = runsSchema.parse(
    await getJson(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/actions/workflows/${DEPLOY_WORKFLOW_FILE}` +
        `/runs?head_sha=${encodeURIComponent(headSha)}`,
    ),
  );

  return runs.workflow_runs.map((run) => ({
    headSha: run.head_sha,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    event: run.event ?? null,
  }));
}

/**
 * Starts one run of `deploy.yml` against `main`.
 *
 * The body is exactly `{"ref":"main"}`. The dispatched run is no more privileged than a push run:
 * `deploy.yml`'s job `if:` still requires `refs/heads/main`, the `production` environment still
 * withholds its secrets from any other ref, and the job still refuses to ship a commit `main` has
 * moved past. See ADR 0014's three `main`-only guards.
 */
export async function dispatchDeploy(environment: Environment): Promise<void> {
  await callGitHub(
    environment,
    `/repos/${environment.GITHUB_REPOSITORY}/actions/workflows/${DEPLOY_WORKFLOW_FILE}/dispatches`,
    { method: "POST", body: JSON.stringify({ ref: DEPLOY_REF }) },
  );
}

/**
 * The whole check: read the tip, read its Deploy runs, decide, and dispatch if the decision says
 * to. Returns the decision so a caller — and a test — can see what was concluded and why.
 */
export async function catchUp(
  environment: Environment,
  now: Date,
): Promise<CatchUpDecision> {
  const tip = await fetchMainTip(environment);
  const runs = await fetchDeployRuns(environment, tip.sha);

  const decision = decideCatchUp({
    tipSha: tip.sha,
    tipCommittedAt: tip.committedAt,
    runsForTip: runs,
    now,
  });

  console.log(`${decision.verdict}: ${decision.reason}`);

  if (decision.dispatch) {
    await dispatchDeploy(environment);
    console.log(
      `Dispatched ${DEPLOY_WORKFLOW_FILE} against ${DEPLOY_REF}. ` +
        "It runs exactly as a push run would, tip-of-main checks included.",
    );
  }

  return decision;
}

async function main(): Promise<void> {
  // `parseEnv` rather than a bare `parse`: it reports the variable's name and what is wrong with
  // it and never its value, and one of these is a token. The optional variable is omitted rather
  // than passed as undefined, so its default applies off a runner.
  const environment = parseEnv(
    environmentSchema,
    {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      ...(process.env.GITHUB_API_URL === undefined
        ? {}
        : { GITHUB_API_URL: process.env.GITHUB_API_URL }),
    },
    "The deploy catch-up check",
  );

  const now = new Date();
  console.log(
    `Checking whether ${environment.GITHUB_REPOSITORY}'s ${DEPLOY_REF} has a Deploy run ` +
      `at ${now.toISOString()}`,
  );

  await catchUp(environment, now);
}

/**
 * Only when run as the script, unlike the other `scripts/` entry points, which call `main()` on
 * import and are harmless because the worst an import can do is fail to parse an environment.
 * This one can start a production deploy, so it must not be startable by importing it — the test
 * beside this file imports these functions.
 */
const entryPoint = process.argv[1];

if (
  entryPoint !== undefined &&
  path.resolve(entryPoint) === path.resolve(fileURLToPath(import.meta.url))
) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
