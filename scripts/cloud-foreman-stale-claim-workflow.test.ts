// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Ticket #530: the stale-claim recovery workflow's guarantees, asserted against the file itself,
 * the way `cloud-foreman-build-workflow.test.ts` and `review-catch-up-workflow.test.ts` assert
 * theirs. What matters here: it holds no secret beyond the job token, it needs no
 * `contents: write`, it runs at least every 15 minutes, and `workflow_dispatch` carries a
 * `dry_run` input the step actually reads.
 */

const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const read = (name: string): string =>
  readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

const FILE = "cloud-foreman-stale-claim.yml";

const stepSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  uses: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const workflowSchema = z.object({
  name: z.string(),
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })).min(1),
    workflow_dispatch: z.object({
      inputs: z.object({
        dry_run: z.object({
          description: z.string(),
          required: z.boolean(),
          type: z.literal("boolean"),
          default: z.literal(false),
        }),
      }),
    }),
  }),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  permissions: z.record(z.string(), z.string()),
  jobs: z.record(
    z.string(),
    z.object({
      "runs-on": z.string(),
      "timeout-minutes": z.number(),
      steps: z.array(stepSchema),
    }),
  ),
});

const text = read(FILE);
const workflow = workflowSchema.parse(parse(text));
const jobs = Object.values(workflow.jobs);
const job = jobs[0]!;

/** Every `secrets.NAME` reference in the file's text. */
function secretNames(source: string): string[] {
  return [...source.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]!);
}

describe("the stale-claim recovery workflow", () => {
  it("is named Cloud Foreman - stale claim, and has exactly one job", () => {
    expect(workflow.name).toBe("Cloud Foreman - stale claim");
    expect(jobs).toHaveLength(1);
  });

  it("is triggered by schedule and workflow_dispatch, and by nothing else", () => {
    expect(Object.keys(workflow.on).sort()).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
  });

  it("runs at least every 15 minutes, off the hour", () => {
    expect(workflow.on.schedule).toHaveLength(1);

    const cron = workflow.on.schedule[0]!.cron.trim();
    const [minute, ...rest] = cron.split(/\s+/);

    expect(rest.join(" ")).toBe("* * * *");

    const minutes = (minute ?? "").split(",").map(Number);

    expect(minutes.length).toBeGreaterThanOrEqual(4);
    expect(minutes.every((value) => value > 0 && value < 60)).toBe(true);

    for (const [index, value] of minutes.entries()) {
      if (index > 0) {
        expect(value - minutes[index - 1]!).toBeLessThanOrEqual(15);
      }
    }
  });

  it("offers a dry_run input, off by default", () => {
    expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(false);
  });

  it("lets only one pass run at a time, and never cancels one in progress", () => {
    expect(workflow.concurrency).toEqual({
      group: "cloud-foreman-stale-claim",
      "cancel-in-progress": false,
    });
  });

  it("writes issues and reads pull requests and Actions, and nothing else — no contents: write", () => {
    expect(workflow.permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "read",
      actions: "read",
    });
  });

  it("checks out without persisting a git credential", () => {
    const checkout = job.steps.find((step) =>
      step.uses?.startsWith("actions/checkout"),
    );
    expect(checkout?.with).toEqual({ "persist-credentials": false });
  });

  it("runs the recovery through the tested script, reading the dry_run input", () => {
    const recover = job.steps.find(
      (step) => step.run === "npm run foreman:stale-claim",
    );
    expect(recover).toBeDefined();
    expect(recover?.env).toEqual({
      GITHUB_TOKEN: "${{ github.token }}",
      DRY_RUN: "${{ inputs.dry_run }}",
    });
  });

  it("names no secret but the job token", () => {
    expect([...new Set(secretNames(text))]).toEqual([]);
    expect(text).not.toContain("secrets.");
  });

  it("holds no database credential, no service role key, and no Claude token", () => {
    for (const forbidden of [
      "DATABASE_URL",
      "MIGRATION_DATABASE_URL",
      "SUPABASE_POOLER_URL",
      "ROLODECK_INGEST_DATABASE_URL",
      "SERVICE_ROLE",
      "VERCEL_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("is the only workflow that runs the stale-claim recovery script", () => {
    const files = readdirSync(WORKFLOW_DIRECTORY).filter((name) =>
      /\.ya?ml$/.test(name),
    );
    const holders = files.filter((name) =>
      read(name).includes("foreman:stale-claim"),
    );
    expect(holders).toEqual([FILE]);
  });
});
