// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Ticket #495: the cloud backup PR-maintenance workflow's guarantees, asserted against the
 * file itself, the way `freshness-workflow.test.ts` asserts `ingest-freshness.yml`'s.
 *
 * What is worth holding here: it triggers the three ways the Ticket asks for, serialises its
 * own runs so two never overlap, asks for only the permissions it needs, and stays thin — one
 * npm script, no decision logic in the YAML.
 */

const WORKFLOW_PATH = fileURLToPath(
  new URL(
    "../.github/workflows/cloud-foreman-pr-maintenance.yml",
    import.meta.url,
  ),
);

const read = (path: string): string => readFileSync(path, "utf8");

const stepSchema = z.looseObject({
  uses: z.string().optional(),
  name: z.string().optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
});

const workflowSchema = z.object({
  name: z.string(),
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })).min(1),
    pull_request: z.object({
      types: z.array(z.string()),
    }),
    workflow_dispatch: z.unknown(),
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

const rawText = read(WORKFLOW_PATH);
const workflow = workflowSchema.parse(parse(rawText));

const jobs = Object.values(workflow.jobs);
const job = jobs[0]!;

describe("the cloud Foreman PR maintenance workflow", () => {
  it("is named Cloud Foreman PR maintenance", () => {
    expect(workflow.name).toBe("Cloud Foreman PR maintenance");
  });

  it("is one job on ubuntu-latest with a bounded timeout", () => {
    expect(jobs).toHaveLength(1);
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  it("runs every 15 minutes, on the pull request events the Ticket names, and can be run by hand", () => {
    expect(workflow.on.schedule).toEqual([{ cron: "*/15 * * * *" }]);
    expect(workflow.on.pull_request.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
    expect(workflow.on.workflow_dispatch).toBeDefined();
  });

  it("serialises its own runs so two never overlap", () => {
    expect(workflow.concurrency).toEqual({
      group: "cloud-foreman-pr-maintenance",
      "cancel-in-progress": false,
    });
  });

  it("asks for exactly the permissions the Ticket specifies, and nothing else", () => {
    expect(workflow.permissions).toEqual({
      "pull-requests": "write",
      issues: "write",
      contents: "write",
      actions: "read",
    });
  });

  it("checks out without persisting credentials, then sets up Node 22 with npm caching", () => {
    const checkout = job.steps[0]!;
    expect(checkout.uses).toBe("actions/checkout@v6");
    expect(checkout.with).toEqual({ "persist-credentials": false });

    const setupNode = job.steps[1]!;
    expect(setupNode.uses).toBe("actions/setup-node@v5");
    expect(setupNode.with).toEqual({ "node-version": 22, cache: "npm" });

    expect(job.steps[2]!.run?.trim()).toBe("npm ci");
  });

  it("stays thin: one npm script carries every decision, not the YAML", () => {
    expect(job.steps).toHaveLength(4);
    const maintainStep = job.steps[3]!;
    expect(maintainStep.run?.trim()).toBe("npm run pr-maintenance");
    expect(maintainStep.env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
  });

  it("names no secret beyond the job's own token", () => {
    const namedSecrets = new Set(
      [...rawText.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]),
    );
    expect([...namedSecrets]).toEqual([]);
    expect(rawText).toContain("github.token");
  });
});
