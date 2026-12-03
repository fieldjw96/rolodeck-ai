// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Ticket #386: the scheduled coverage-report workflow's guarantees, asserted against the file
 * itself, the way `freshness-workflow.test.ts` and `deploy-workflow.test.ts` assert theirs.
 *
 * The report already limits what it prints to aggregates (docs/coverage.md), so what this
 * holds is narrower: that the workflow publishes nothing beyond the job summary and the
 * artifact, redacts a credential the same way `ingest-run.yml` does, and is not mistaken for
 * an ingest Source.
 */

const WORKFLOW_PATH = fileURLToPath(
  new URL("../.github/workflows/coverage-report.yml", import.meta.url),
);
const INGEST_RUN_PATH = fileURLToPath(
  new URL("../.github/workflows/ingest-run.yml", import.meta.url),
);

const read = (path: string): string => readFileSync(path, "utf8");

const stepSchema = z.looseObject({
  uses: z.string().optional(),
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
});

const workflowSchema = z.object({
  name: z.string(),
  on: z.object({
    workflow_dispatch: z.unknown(),
    schedule: z.array(z.object({ cron: z.string() })).min(1),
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

const RUN_COMMAND =
  "set -o pipefail\nnpm run report:coverage -- --json coverage-report.json | tee /tmp/coverage-report.md";

/** The two credential-redacting sed expressions `ingest-run.yml` uses. */
function redactionExpressions(text: string): string[] {
  return [...text.matchAll(/-e\s+'([^']*)'/g)].map((match) => match[1]!);
}

describe("the coverage report workflow", () => {
  it("is named Coverage report", () => {
    expect(workflow.name).toBe("Coverage report");
  });

  it("is one job on ubuntu-latest with a 15 minute timeout", () => {
    expect(jobs).toHaveLength(1);
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBe(15);
  });

  it("can be run by hand and runs every Monday at 17:00 UTC", () => {
    expect(workflow.on.workflow_dispatch).toBeDefined();
    expect(workflow.on.schedule).toEqual([{ cron: "0 17 * * 1" }]);
  });

  it("asks for reading the repository only", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
  });

  it("serialises its own runs rather than cancelling one in progress", () => {
    expect(workflow.concurrency).toEqual({
      group: "coverage-report",
      "cancel-in-progress": false,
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

  it("runs the report with exactly one env var, the ingest credential", () => {
    const reportStep = job.steps[3]!;
    expect(reportStep.run?.trim()).toBe(RUN_COMMAND);
    expect(reportStep.env).toEqual({
      ROLODECK_INGEST_DATABASE_URL:
        "${{ secrets.ROLODECK_INGEST_DATABASE_URL }}",
    });
  });

  it("publishes the report to the job summary, redacting the same way ingest-run.yml does", () => {
    const summaryStep = job.steps[4]!;
    expect(summaryStep.if).toBe("always()");

    const run = summaryStep.run ?? "";
    expect(run).toContain("/tmp/coverage-report.md");
    expect(run).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(run).toContain("The report did not run.");

    expect(redactionExpressions(run)).toEqual(
      redactionExpressions(read(INGEST_RUN_PATH)),
    );
  });

  it("uploads the JSON report as an artifact only on success", () => {
    const uploadStep = job.steps[5]!;
    expect(uploadStep.uses).toBe("actions/upload-artifact@v4");
    expect(uploadStep.if).toBe("success()");
    expect(uploadStep.with).toEqual({
      name: "coverage-report",
      path: "coverage-report.json",
      "retention-days": 90,
    });
  });

  it("has exactly these six steps, in this order", () => {
    expect(job.steps).toHaveLength(6);
  });

  it("publishes nothing else: no gh, no github.token, and no secret but the ingest credential", () => {
    expect(rawText).not.toMatch(/\bgh\s/);
    expect(rawText).not.toContain("github.token");

    const namedSecrets = new Set(
      [...rawText.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]),
    );
    expect([...namedSecrets]).toEqual(["ROLODECK_INGEST_DATABASE_URL"]);
  });

  it("does not call ingest-run.yml, so it is not read as an ingest Source", () => {
    // The file's own comments may name ingest-run.yml in passing; what matters is that no
    // step's `uses` calls it, since that is the only thing ingestSources() looks for.
    for (const candidateJob of Object.values(workflow.jobs)) {
      for (const step of candidateJob.steps) {
        expect(step.uses ?? "").not.toContain("ingest-run.yml");
      }
    }
  });
});
