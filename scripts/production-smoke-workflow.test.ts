// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { DEFAULT_BASE_URL } from "../lib/smoke/options";

/**
 * Ticket #374: the scheduled production smoke test's guarantees, asserted against the file
 * itself, the way `deploy-workflow.test.ts` asserts the deploy's.
 *
 * `npm run smoke` used to run only as the last step of a deploy, so production could break
 * between merges and nobody heard about it until the next one happened to touch the same thing.
 * This workflow reuses the same script on a schedule and raises an alarm the way `deploy.yml`
 * does; the properties that make that safe, and that keep it from quietly growing the one other
 * credential ADR 0014 reserves for the deploy, are checked here rather than left to a comment.
 */

const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const read = (name: string): string =>
  readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

const stringMap = z.record(z.string(), z.string());

const stepSchema = z.object({
  id: z.string(),
  name: z.string(),
  if: z.string().optional(),
  run: z.string().optional(),
  env: stringMap.optional(),
  "continue-on-error": z.unknown().optional(),
});

const workflowSchema = z.object({
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })).min(1),
    workflow_dispatch: z.unknown(),
  }),
  permissions: z.record(z.string(), z.string()),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  jobs: z.record(
    z.string(),
    z.object({
      if: z.string(),
      environment: z.string(),
      "runs-on": z.string(),
      "timeout-minutes": z.number(),
      env: stringMap.optional(),
      steps: z.array(stepSchema),
    }),
  ),
});

const workflow = workflowSchema.parse(parse(read("production-smoke.yml")));
const deployText = read("deploy.yml");
const deployWorkflow = z
  .object({
    jobs: z.record(z.string(), z.object({ env: stringMap.optional() })),
  })
  .parse(parse(deployText));

const jobs = Object.values(workflow.jobs);
const job = jobs[0]!;
type Step = z.infer<typeof stepSchema>;

function step(id: string): Step {
  const found = job.steps.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no step with id "${id}"`);
  return found;
}

const indexOf = (id: string): number => job.steps.indexOf(step(id));

/** Every `secrets.NAME` reference in a workflow's text. */
function secretNames(text: string): string[] {
  return [...text.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]!);
}

const DEPLOY_ALARM_TITLE_PREFIX = "Deploy to production failed";

describe("the production smoke workflow", () => {
  it("has exactly one job", () => {
    expect(jobs).toHaveLength(1);
  });

  it("is triggered by schedule and workflow_dispatch, and by nothing else", () => {
    expect(workflow.on).toEqual({
      schedule: [{ cron: "41 */6 * * *" }],
      workflow_dispatch: {},
    });
  });

  it("asks for reading the repository and writing issues, and nothing else", () => {
    expect(workflow.permissions).toEqual({
      contents: "read",
      issues: "write",
    });
  });

  it("has its own concurrency group, distinct from the deploy's", () => {
    expect(workflow.concurrency).toEqual({
      group: "production-smoke",
      "cancel-in-progress": false,
    });
    expect(workflow.concurrency.group).not.toBe("production");
  });

  it("runs only on main, in the production environment, with a bounded timeout", () => {
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.environment).toBe("production");
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBe(15);
  });

  it("holds no secrets. reference at job level, and exactly the two job-level env vars", () => {
    expect(job.env).toEqual({
      PRODUCTION_URL: DEFAULT_BASE_URL,
      SMOKE_ALARM_TITLE_PREFIX: "Production smoke test failing",
    });
    expect(JSON.stringify(job.env ?? {})).not.toContain("secrets.");
  });

  it("smoke tests the production URL the smoke test itself defaults to", () => {
    expect(job.env?.PRODUCTION_URL).toBe(DEFAULT_BASE_URL);
  });

  it("runs the steps in order: checkout, setup_node, install, browsers, smoke, close_alarm, report", () => {
    expect(job.steps.map((s) => s.id)).toEqual([
      "checkout",
      "setup_node",
      "install",
      "browsers",
      "smoke",
      "close_alarm",
      "report",
    ]);
  });

  it("gives the checkout, setup, install and browser steps no env at all", () => {
    for (const id of ["checkout", "setup_node", "install", "browsers"]) {
      expect(step(id).env, `step "${id}" must have no env`).toBeUndefined();
    }
    const firstWithEnv = job.steps.findIndex((s) => s.env !== undefined);
    expect(firstWithEnv).toBe(indexOf("smoke"));
  });

  it("checks out without persisting credentials", () => {
    const checkout = step("checkout");
    expect(checkout.run).toBeUndefined();
  });

  it("reuses npm run smoke exactly, with only the two smoke secrets and the report path", () => {
    const smoke = step("smoke");
    expect(smoke.run).toBe('npm run smoke -- "$PRODUCTION_URL"');
    expect(smoke.env).toEqual({
      ROLODECK_SMOKE_EMAIL: "${{ secrets.ROLODECK_SMOKE_EMAIL }}",
      ROLODECK_SMOKE_PASSWORD: "${{ secrets.ROLODECK_SMOKE_PASSWORD }}",
      SMOKE_REPORT: "${{ runner.temp }}/smoke-report.md",
    });
  });

  it("names no secret beyond the two smoke credentials, anywhere in the file", () => {
    expect(
      [...new Set(secretNames(read("production-smoke.yml")))].sort(),
    ).toEqual(["ROLODECK_SMOKE_EMAIL", "ROLODECK_SMOKE_PASSWORD"].sort());
  });

  it("lets nothing run after a failed step except the failure report", () => {
    const last = job.steps.at(-1)!;
    expect(last.id).toBe("report");
    expect(last.if).toBe("failure() || cancelled()");

    for (const s of job.steps.slice(0, -1)) {
      expect(s.if, `step "${s.id}" must not have an if:`).toBeUndefined();
      expect(
        s["continue-on-error"],
        `step "${s.id}" must not continue on error`,
      ).toBeUndefined();
    }
  });

  it("gives close_alarm only the token, no if:, and no continue-on-error", () => {
    const close = step("close_alarm");
    expect(close.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    expect(close.if).toBeUndefined();
    expect(close["continue-on-error"]).toBeUndefined();
  });

  it("closes every matching alarm as completed, and never opens a new one", () => {
    const run = step("close_alarm").run ?? "";
    expect(run).toContain("gh issue close");
    expect(run).toContain("--reason completed");
    expect(run).not.toContain("gh issue create");
    expect(run).toContain("$SMOKE_ALARM_TITLE_PREFIX");
    expect(run).toContain("Production passed the scheduled smoke test.");
  });

  it("gives report only the token and the job status, naming no secret", () => {
    const report = step("report");
    expect(report.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      JOB_STATUS: "${{ job.status }}",
    });
    expect(JSON.stringify(report.env ?? {})).not.toContain("secrets.");
  });

  it("builds the failure body from the report file, or a named fallback, then the run URL", () => {
    const run = step("report").run ?? "";
    expect(run).toContain('report_file="$RUNNER_TEMP/smoke-report.md"');
    expect(run).toContain('if [ -s "$report_file" ]; then');
    expect(run).toContain(
      "The smoke test failed before it reported any check " +
        "(an install or browser step, or the run was cancelled).",
    );
    expect(run).toMatch(/Run: %s[\s\S]*run_url/);
    expect(run).toContain("$SMOKE_ALARM_TITLE_PREFIX");
  });

  it("comments on the first open alarm instead of opening a second, and titles a new one exactly the prefix", () => {
    const run = step("report").run ?? "";
    expect(run).toContain("gh issue comment");
    expect(run).toContain(
      'gh issue create --repo "$GITHUB_REPOSITORY" --title "$prefix"',
    );
    expect(run).not.toContain('--title "$prefix:');
  });

  it("never names MIGRATION_DATABASE_URL, SUPABASE_POOLER_URL or VERCEL_TOKEN", () => {
    const named = new Set(secretNames(read("production-smoke.yml")));
    for (const name of [
      "MIGRATION_DATABASE_URL",
      "SUPABASE_POOLER_URL",
      "VERCEL_TOKEN",
    ]) {
      expect(named.has(name)).toBe(false);
    }
  });

  it("does not call ingest-run.yml, so it is not mistaken for an ingest Source", () => {
    expect(read("production-smoke.yml")).not.toContain("ingest-run.yml");
  });
});

describe("the two alarm prefixes", () => {
  const smokePrefix = (
    parse(read("production-smoke.yml")) as {
      jobs: Record<string, { env: { SMOKE_ALARM_TITLE_PREFIX: string } }>;
    }
  ).jobs["smoke"]!.env.SMOKE_ALARM_TITLE_PREFIX;
  const deployPrefix = (
    deployWorkflow.jobs["deploy"]! as { env?: Record<string, string> }
  ).env?.["DEPLOY_ALARM_TITLE_PREFIX"];

  it("are read from each file rather than hardcoded here", () => {
    expect(smokePrefix).toBe("Production smoke test failing");
    expect(deployPrefix).toBe(DEPLOY_ALARM_TITLE_PREFIX);
  });

  it("cannot match each other's issues: neither is a prefix of the other", () => {
    expect(deployPrefix!.startsWith(smokePrefix)).toBe(false);
    expect(smokePrefix.startsWith(deployPrefix!)).toBe(false);
  });
});

describe("no other workflow may hold the deploy's database credentials", () => {
  // VERCEL_TOKEN used to be exclusive to deploy.yml too, but Ticket #422's amendment to ADR
  // 0014 lets production-runtime-errors.yml name it as well; that exclusivity is checked in
  // scripts/deploy-workflow.test.ts instead, against the pair it is now allowed to be. The two
  // database credentials stay deploy.yml's alone.
  const CREDENTIALS = ["MIGRATION_DATABASE_URL", "SUPABASE_POOLER_URL"];

  const files = readdirSync(WORKFLOW_DIRECTORY).filter((name) =>
    /\.ya?ml$/.test(name),
  );

  it("sees the deploy workflow among the files it scans", () => {
    expect(files).toContain("deploy.yml");
  });

  for (const credential of CREDENTIALS) {
    it(`names ${credential} in deploy.yml and in no other workflow file`, () => {
      // As a secret reference, not plain text: ci.yml's env comment names
      // MIGRATION_DATABASE_URL and SUPABASE_POOLER_URL in prose, explaining why its local
      // Postgres role differs from production's split, without holding either credential.
      const holders = files.filter((name) =>
        read(name).includes(`secrets.${credential}`),
      );
      expect(holders).toEqual(["deploy.yml"]);
    });
  }
});
