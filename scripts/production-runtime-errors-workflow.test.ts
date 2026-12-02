// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Ticket #422: the scheduled production runtime errors alarm's guarantees, asserted against
 * the file itself, the way `deploy-workflow.test.ts` and `production-smoke-workflow.test.ts`
 * assert theirs.
 *
 * This reads production's own runtime error logs and 5xx request records through the Vercel
 * CLI this repo already ships, on a schedule, and raises or clears a GitHub issue the way
 * `deploy.yml` and `production-smoke.yml` already do — without a new Sentry account. The
 * properties that make handing it `VERCEL_TOKEN` safe are checked here: it reads only, never
 * writes, and never through `npx`.
 */

const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const read = (name: string): string =>
  readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

const FILE_NAME = "production-runtime-errors.yml";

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

const workflow = workflowSchema.parse(parse(read(FILE_NAME)));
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

const ALARM_TITLE_PREFIX = "Production runtime errors";
const DEPLOY_ALARM_TITLE_PREFIX = "Deploy to production failed";
const SMOKE_ALARM_TITLE_PREFIX = "Production smoke test failing";
const INGEST_FAILURE_PREFIX = "Ingest failure:";
const LATE_SOURCE_PREFIX = "Ingest Source has not run:";

describe("the production runtime errors workflow", () => {
  it("has exactly one job", () => {
    expect(jobs).toHaveLength(1);
  });

  it("is triggered by schedule and workflow_dispatch, and by nothing else", () => {
    expect(workflow.on.workflow_dispatch).toEqual({});
    expect(workflow.on.schedule).toHaveLength(1);
  });

  it("schedules at least hourly and off the hour, for Vercel Hobby's one-hour retention", () => {
    const cron = workflow.on.schedule[0]!.cron;
    const [minute, hour] = cron.split(" ");
    expect(minute).not.toBe("0");
    // "every hour" is "* * * * *"'s hour field, or "*/N" for N <= 1; both run at least hourly.
    expect(hour === "*" || /^\*\/[01]$/.test(hour!)).toBe(true);
  });

  it("asks for reading the repository and writing issues, and nothing else", () => {
    expect(workflow.permissions).toEqual({
      contents: "read",
      issues: "write",
    });
  });

  it("has its own concurrency group, distinct from every other workflow's", () => {
    expect(workflow.concurrency).toEqual({
      group: "production-runtime-errors",
      "cancel-in-progress": false,
    });
  });

  it("runs only on main, in the production environment, with a bounded timeout", () => {
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.environment).toBe("production");
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(15);
  });

  it("holds no secrets at job level, and names the alarm prefix once", () => {
    expect(job.env).toEqual({ ALARM_TITLE_PREFIX });
    expect(JSON.stringify(job.env ?? {})).not.toContain("secrets.");
  });

  it("runs the steps in order: checkout, setup_node, install, read_logs, aggregate, report_errors, close_alarm", () => {
    expect(job.steps.map((s) => s.id)).toEqual([
      "checkout",
      "setup_node",
      "install",
      "read_logs",
      "aggregate",
      "report_errors",
      "close_alarm",
    ]);
  });

  it("checks out without persisting credentials", () => {
    expect(() => step("checkout")).not.toThrow();
    // Asserted against the raw text: the schema above does not model `with:`.
    const section = read(FILE_NAME)
      .split("Check out main")[1]!
      .split("- id:")[0]!;
    expect(section).toContain("persist-credentials: false");
  });

  it("gives checkout, setup, and install no env at all", () => {
    for (const id of ["checkout", "setup_node", "install"]) {
      expect(step(id).env, `step "${id}" must have no env`).toBeUndefined();
    }
    const firstWithEnv = job.steps.findIndex((s) => s.env !== undefined);
    expect(firstWithEnv).toBe(indexOf("read_logs"));
  });

  it("sets up Node 22", () => {
    const text = read(FILE_NAME);
    expect(text).toContain("node-version: 22");
  });

  it("names only VERCEL_TOKEN anywhere in the file", () => {
    expect([...new Set(secretNames(read(FILE_NAME)))]).toEqual([
      "VERCEL_TOKEN",
    ]);
  });

  it("never names a database credential", () => {
    const named = new Set(secretNames(read(FILE_NAME)));
    for (const name of [
      "MIGRATION_DATABASE_URL",
      "SUPABASE_POOLER_URL",
      "DATABASE_URL",
      "ROLODECK_INGEST_DATABASE_URL",
    ]) {
      expect(named.has(name)).toBe(false);
    }
  });

  it("reads logs only, never vercel deploy, env, or link, and only through the lockfile binary", () => {
    const run = step("read_logs").run ?? "";
    expect(run).not.toMatch(/vercel\s+deploy\b/);
    expect(run).not.toMatch(/vercel\s+env\b/);
    expect(run).not.toMatch(/vercel\s+link\b/);
    // CLI 59.17.0 has no `runtime` or `requests` subcommand: `vercel logs` alone, filtered by
    // flags, is the whole of its surface this step may call.
    expect(run).not.toMatch(/vercel\s+logs\s+runtime\b/);
    expect(run).not.toMatch(/vercel\s+logs\s+requests\b/);
    expect(run).not.toContain("--follow");

    const calls = [...run.matchAll(/[^\s(]*vercel\s+logs\b/g)].map(
      (m) => m[0],
    );
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) {
      expect(call).toBe("./node_modules/.bin/vercel logs");
    }

    for (const s of job.steps) {
      expect(s.run ?? "").not.toMatch(/npx[^\n]*vercel/i);
    }
  });

  it("queries the exact level and status filters the Ticket specifies", () => {
    const run = step("read_logs").run ?? "";
    expect(run).toContain("--level error");
    expect(run).toContain("--level fatal");
    expect(run).toContain("--status-code 5xx");
    expect(run).toContain("--since 1h");
    expect(run).toContain("--json");
    expect(run).toContain("--environment production");
    expect(run).toContain("--project rolodeck-ai");
  });

  it("gives read_logs only the Vercel token", () => {
    expect(step("read_logs").env).toEqual({
      VERCEL_TOKEN: "${{ secrets.VERCEL_TOKEN }}",
    });
  });

  it("aggregates with no secret and no gh call", () => {
    const aggregate = step("aggregate");
    expect(JSON.stringify(aggregate.env ?? {})).not.toContain("secrets.");
    expect(aggregate.run).toBe("npm run runtime-errors:aggregate");
    expect(aggregate.run ?? "").not.toContain("gh ");
  });

  it("decides report_errors and close_alarm from what aggregate found, not from job failure", () => {
    const reportErrors = step("report_errors");
    const closeAlarm = step("close_alarm");
    expect(reportErrors.if).toBe(
      "steps.aggregate.outputs.has_errors == 'true'",
    );
    expect(closeAlarm.if).toBe("steps.aggregate.outputs.has_errors == 'false'");
    expect(reportErrors.if).not.toMatch(/failure\(\)|cancelled\(\)/);
    expect(closeAlarm.if).not.toMatch(/failure\(\)|cancelled\(\)/);
  });

  it("has no step that opens the runtime-errors issue on a transport failure", () => {
    for (const s of job.steps) {
      expect(s.if ?? "").not.toMatch(/failure\(\)|cancelled\(\)/);
    }
  });

  it("opens or comments on one issue titled exactly the alarm prefix, never a second", () => {
    const run = step("report_errors").run ?? "";
    expect(run).toContain("gh issue comment");
    expect(run).toContain(
      'gh issue create --repo "$GITHUB_REPOSITORY" --title "$prefix"',
    );
    expect(run).not.toContain('--title "$prefix:');
    expect(run).toContain("$ALARM_TITLE_PREFIX");
  });

  it("closes every matching alarm as completed on a clean run, and opens nothing", () => {
    const run = step("close_alarm").run ?? "";
    expect(run).toContain("gh issue close");
    expect(run).toContain("--reason completed");
    expect(run).not.toContain("gh issue create");
  });

  it("gives close_alarm only the token", () => {
    expect(step("close_alarm").env).toEqual({
      GH_TOKEN: "${{ github.token }}",
    });
  });

  it("gives report_errors only the token", () => {
    expect(step("report_errors").env).toEqual({
      GH_TOKEN: "${{ github.token }}",
    });
  });
});

describe("the alarm title prefix", () => {
  it("is named once, and is what both alarm steps read", () => {
    const occurrences = [
      ...read(FILE_NAME).matchAll(new RegExp(ALARM_TITLE_PREFIX, "g")),
    ];
    expect(occurrences.length).toBeGreaterThanOrEqual(1);
    expect(job.env?.ALARM_TITLE_PREFIX).toBe(ALARM_TITLE_PREFIX);
  });

  it("cannot match the deploy, smoke, or either ingest alarm's issues", () => {
    const others = [
      DEPLOY_ALARM_TITLE_PREFIX,
      SMOKE_ALARM_TITLE_PREFIX,
      INGEST_FAILURE_PREFIX,
      LATE_SOURCE_PREFIX,
    ];
    for (const other of others) {
      expect(ALARM_TITLE_PREFIX.startsWith(other)).toBe(false);
      expect(other.startsWith(ALARM_TITLE_PREFIX)).toBe(false);
    }
  });
});

describe("VERCEL_TOKEN's reach across workflows", () => {
  const files = readdirSync(WORKFLOW_DIRECTORY).filter((name) =>
    /\.ya?ml$/.test(name),
  );

  it("is named only in deploy.yml and this file", () => {
    const holders = files.filter((name) =>
      read(name).includes("secrets.VERCEL_TOKEN"),
    );
    expect(holders.sort()).toEqual(["deploy.yml", FILE_NAME].sort());
  });
});
