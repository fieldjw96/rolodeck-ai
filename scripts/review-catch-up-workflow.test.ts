// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import {
  HEAD_SETTLE_MS,
  REVIEW_CHECK_NAME,
  REVIEW_WORKFLOW_FILE,
  REVIEW_WORKFLOW_NAME,
} from "../lib/review-catch-up/rule";

/**
 * Ticket #516: the catch-up workflow's guarantees, and the Gate's new dispatch trigger, asserted
 * against the files themselves — the way `freshness-workflow.test.ts` and
 * `production-smoke-workflow.test.ts` assert theirs.
 *
 * Three properties are worth holding here. The catch-up holds no secret and no environment: the
 * job token is all it needs, and a workflow that could reach a database would be a second
 * credential in Actions, which ADR 0013 does not allow. It stays thin, so the deciding stays in
 * `npm run test`. And `claude-review.yml`'s existing triggers stay exactly as they are: the
 * absent `synchronize` cost 19 reviews in a day when it was present, and `paths-ignore` is what
 * keeps a pull request editing the Gate from a red X claiming a review ran.
 */

const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const read = (name: string): string =>
  readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

const CATCH_UP_FILE = "review-catch-up.yml";
const CATCH_UP_SCRIPT = "npm run review:catch-up";

/** Every `secrets.NAME` reference in a workflow's text. */
function secretNames(text: string): string[] {
  return [...text.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]!);
}

const catchUpSchema = z.object({
  name: z.string(),
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })),
    workflow_dispatch: z.unknown(),
  }),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  permissions: z.record(z.string(), z.string()),
  jobs: z.record(
    z.string(),
    z.looseObject({
      "runs-on": z.string(),
      environment: z.unknown().optional(),
      steps: z.array(
        z.looseObject({
          uses: z.string().optional(),
          run: z.string().optional(),
          env: z.record(z.string(), z.string()).optional(),
        }),
      ),
    }),
  ),
});

const catchUpText = read(CATCH_UP_FILE);
const catchUp = catchUpSchema.parse(parse(catchUpText));
const catchUpJobs = Object.values(catchUp.jobs);
const catchUpJob = catchUpJobs[0]!;
const catchUpRuns = catchUpJob.steps
  .map((step) => step.run?.trim())
  .filter(Boolean);

describe("the review catch-up workflow", () => {
  it("is named Review catch-up, and is one job", () => {
    expect(catchUp.name).toBe("Review catch-up");
    expect(catchUpJobs).toHaveLength(1);
  });

  it("is triggered by schedule and workflow_dispatch, and by nothing else", () => {
    expect(Object.keys(catchUp.on).sort()).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
  });

  it("runs every 15 minutes, off the hour", () => {
    expect(catchUp.on.schedule).toHaveLength(1);

    const cron = catchUp.on.schedule[0]!.cron.trim();
    const [minute, ...rest] = cron.split(/\s+/);

    expect(rest.join(" ")).toBe("* * * *");

    const minutes = minute!.split(",").map(Number);

    expect(minutes).toHaveLength(4);
    expect(minutes.some((value) => value === 0)).toBe(false);

    for (const [index, value] of minutes.entries()) {
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThan(60);

      if (index > 0) {
        expect(value - minutes[index - 1]!).toBe(15);
      }
    }
  });

  it("gives a head commit less time to settle than one pass apart, so nothing waits three passes", () => {
    expect(HEAD_SETTLE_MS).toBeLessThan(15 * 60 * 1000);
  });

  it("asks for reading the repository, pull requests and checks, and writing Actions, and nothing else", () => {
    expect(catchUp.permissions).toEqual({
      contents: "read",
      "pull-requests": "read",
      checks: "read",
      actions: "write",
    });
  });

  it("has its own concurrency group and never cancels a pass halfway", () => {
    expect(catchUp.concurrency).toEqual({
      group: "review-catch-up",
      "cancel-in-progress": false,
    });
    expect(catchUp.concurrency.group).not.toBe("production");
  });

  it("names no secret at all, anywhere in the file", () => {
    expect(secretNames(catchUpText)).toEqual([]);
    expect(catchUpText).toContain("${{ github.token }}");
  });

  it("declares no environment, so it can reach none of the deploy's secrets", () => {
    expect(catchUpJob.environment).toBeUndefined();
    expect(catchUpText).not.toContain("environment:");
  });

  it("checks out, installs, and runs one npm script — no logic in the YAML", () => {
    expect(catchUpRuns).toEqual(["npm ci", CATCH_UP_SCRIPT]);
    expect(catchUpJob.steps.map((step) => step.uses).filter(Boolean)).toEqual([
      "actions/checkout@v6",
      "actions/setup-node@v5",
    ]);
  });

  it("hands the job token to the one step that needs it, and to no other", () => {
    expect(
      catchUpJob.steps
        .filter((step) => step.env?.["GITHUB_TOKEN"] !== undefined)
        .map((step) => step.run?.trim()),
    ).toEqual([CATCH_UP_SCRIPT]);
  });

  it("does not call ingest-run.yml, so it is not mistaken for an ingest Source", () => {
    expect(catchUpText).not.toContain("ingest-run.yml");
  });
});

const reviewSchema = z.object({
  name: z.string(),
  "run-name": z.string(),
  on: z.object({
    pull_request: z.object({
      types: z.array(z.string()),
      "paths-ignore": z.array(z.string()),
    }),
    issue_comment: z.object({ types: z.array(z.string()) }),
    workflow_dispatch: z.object({
      inputs: z.record(
        z.string(),
        z.looseObject({
          required: z.boolean(),
          type: z.string(),
        }),
      ),
    }),
  }),
  env: z.record(z.string(), z.string()),
  jobs: z.record(
    z.string(),
    z.looseObject({
      if: z.string(),
      steps: z.array(
        z.looseObject({
          name: z.string().optional(),
          if: z.string().optional(),
          uses: z.string().optional(),
          with: z.record(z.string(), z.unknown()).optional(),
          run: z.string().optional(),
        }),
      ),
    }),
  ),
});

const reviewText = read(REVIEW_WORKFLOW_FILE);
const review = reviewSchema.parse(parse(reviewText));
const reviewJob = Object.values(review.jobs)[0]!;

describe("the review Gate's triggers", () => {
  it("is still named what review-catch-up.yml looks for", () => {
    expect(review.name).toBe(REVIEW_WORKFLOW_NAME);
  });

  it("still fires on pull_request for exactly opened, reopened and ready_for_review", () => {
    // `synchronize` is deliberately absent: it reviewed every push, 19 reviews in one day
    // against 4 Runs. The catch-up exists so that its absence does not strand a pull request.
    expect(review.on.pull_request.types).toEqual([
      "opened",
      "reopened",
      "ready_for_review",
    ]);
    expect(review.on.pull_request.types).not.toContain("synchronize");
  });

  it("still ignores its own file on pull_request, since it cannot review a change to itself", () => {
    expect(review.on.pull_request["paths-ignore"]).toEqual([
      `.github/workflows/${REVIEW_WORKFLOW_FILE}`,
    ]);
  });

  it("still fires on a created issue_comment, filtered to /review on a pull request", () => {
    expect(review.on.issue_comment.types).toEqual(["created"]);
    expect(reviewJob.if).toContain(
      "startsWith(github.event.comment.body, '/review')",
    );
    expect(reviewJob.if).toContain("github.event.issue.pull_request != null");
  });
});

describe("the review Gate accepts its own catch-up's dispatches", () => {
  it("allows the claude-code-action step to run when github-actions dispatched it", () => {
    // Ticket #523: `review-catch-up.yml` dispatches as `github-actions[bot]`, and
    // claude-code-action refuses any non-human actor it is not told to allow.
    const agentStep = reviewJob.steps.find((step) =>
      step.uses?.startsWith("anthropics/claude-code-action"),
    )!;

    expect(String(agentStep.with?.["allowed_bots"])).toContain(
      "github-actions",
    );
  });
});

describe("the review Gate's dispatch trigger", () => {
  it("takes one required string input, the pull request number", () => {
    expect(Object.keys(review.on.workflow_dispatch.inputs)).toEqual([
      "pull_request",
    ]);

    const input = review.on.workflow_dispatch.inputs["pull_request"]!;

    expect(input.required).toBe(true);
    expect(input.type).toBe("string");
  });

  it("admits the dispatch event in the job's if:, alongside the two it already admitted", () => {
    expect(reviewJob.if).toContain("github.event_name == 'pull_request'");
    expect(reviewJob.if).toContain("github.event_name == 'workflow_dispatch'");
  });

  it("resolves PR from the input when neither event number is there", () => {
    expect(review.env["PR"]).toBe(
      "${{ github.event.pull_request.number || github.event.issue.number || github.event.inputs.pull_request }}",
    );
  });

  it("checks out the pull request's head for all three event shapes", () => {
    const checkout = reviewJob.steps.find((step) =>
      step.uses?.startsWith("actions/checkout"),
    )!;

    expect(checkout.with?.["ref"]).toBe(
      "refs/pull/${{ github.event.pull_request.number || github.event.issue.number || github.event.inputs.pull_request }}/head",
    );
  });

  it("ends its run name in the pull request number, whichever event started it", () => {
    // How review-catch-up.yml sees a review that is queued but has posted no check yet.
    expect(review["run-name"]).toBe(
      "Claude Review #${{ github.event.pull_request.number || github.event.issue.number || github.event.inputs.pull_request }}",
    );
    expect(review["run-name"].endsWith("}}")).toBe(true);
  });

  it("posts the head-commit check for every event but pull_request", () => {
    const step = reviewJob.steps.find(
      (candidate) =>
        candidate.name === "Post a check on the pull request's head commit",
    )!;

    expect(step.if).toBe("always() && github.event_name != 'pull_request'");
    expect(step.run).toContain(`-f name="${REVIEW_CHECK_NAME}"`);
    expect(step.run).toContain('head_sha="$sha"');
  });
});
