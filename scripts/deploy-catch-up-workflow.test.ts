// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { TIP_GRACE_MS } from "../lib/deploy-catch-up/decision";

/**
 * Ticket #515: the catch-up workflow's guarantees, asserted against the workflow file itself,
 * the way `freshness-workflow.test.ts` does for `ingest-freshness.yml`.
 *
 * This workflow can start a production deploy, which makes three properties worth holding here
 * rather than trusting. It asks for the narrowest permission that can dispatch a workflow and
 * nothing more. It holds no secret and declares no `environment:`, so it carries nothing
 * production-shaped of its own — ADR 0014's two database credentials and ADR 0013's ingest one
 * stay where they are. And it stays thin: the moment the rule moves into a `run:` block it stops
 * being covered by `npm test`.
 */

const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const FILE = "deploy-catch-up.yml";

const read = (name: string): string =>
  readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

const CATCH_UP_SCRIPT = "npm run deploy:catch-up";

const workflowSchema = z.object({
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
      "timeout-minutes": z.number().optional(),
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

const text = read(FILE);
/** The file as YAML, unvalidated, for the assertions about what is *absent*. */
const raw = parse(text) as Record<string, unknown>;
const workflow = workflowSchema.parse(raw);

/** Lines that are YAML rather than comment, so prose about `environment:` is not mistaken for it. */
const yamlLines = text
  .split("\n")
  .filter((line) => !/^\s*#/.test(line) && line.trim() !== "");

const jobs = Object.values(workflow.jobs);
const job = jobs[0]!;
const runs = job.steps.map((step) => step.run?.trim()).filter(Boolean);

describe("the deploy catch-up workflow", () => {
  it("is named Deploy catch-up, and is one job", () => {
    expect(workflow.name).toBe("Deploy catch-up");
    expect(jobs).toHaveLength(1);
  });

  it("has exactly two triggers: one schedule and workflow_dispatch", () => {
    // Read off the raw YAML, not the parsed schema, which would strip a third trigger silently.
    expect(Object.keys(raw["on"] as Record<string, unknown>).sort()).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on.workflow_dispatch).toBeDefined();
  });

  it("runs every 15 minutes, off the hour, so a missed deploy lands within ~25 minutes", () => {
    // Off the hour because that is where the scheduler's own queue is deepest, and the same
    // reason `ingest-freshness.yml` gives. The cadence is read against the rule's own grace
    // rather than restated: grace plus interval is the worst-case latency anyone is promised in
    // docs/deploying.md, and loosening either without the other would make that promise wrong.
    const cron = workflow.on.schedule[0]!.cron.trim();
    const [minute, ...rest] = cron.split(/\s+/);

    expect(rest.join(" ")).toBe("* * * *");

    const minutes = minute!.split(",").map(Number);

    expect(minutes).toHaveLength(4);
    expect(minutes.every((value) => value % 15 !== 0)).toBe(true);

    const sorted = [...minutes].sort((a, b) => a - b);
    const gaps = sorted.map((value, index) =>
      index === 0 ? value + 60 - sorted.at(-1)! : value - sorted[index - 1]!,
    );

    expect(gaps).toEqual([15, 15, 15, 15]);
    expect(TIP_GRACE_MS / 60_000 + Math.max(...gaps)).toBeLessThanOrEqual(25);
  });

  it("asks for reading the repository and writing Actions, and nothing else", () => {
    // `actions: write` is the narrowest permission that can dispatch a workflow. It cannot
    // push, cannot read a secret, and cannot open an issue.
    expect(workflow.permissions).toEqual({
      contents: "read",
      actions: "write",
    });
  });

  it("serialises its own runs rather than cancelling one mid-dispatch", () => {
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    // Not `deploy.yml`'s `production` group: this job must never queue behind the deploy it is
    // waiting to observe.
    expect(workflow.concurrency.group).toBe("deploy-catch-up");
    expect(workflow.concurrency.group).not.toBe("production");
  });

  it("declares no environment, so no environment secret can reach it", () => {
    expect(job.environment).toBeUndefined();
    expect(yamlLines.filter((line) => /^\s*environment:/.test(line))).toEqual(
      [],
    );
  });

  it("names no secret at all, only the job token", () => {
    // ADR 0013 allows exactly one database credential in Actions and ADR 0014 widens that by two
    // in the `production` environment only. This workflow is part of neither widening, and the
    // simplest way to stay out of both is to name nothing from the `secrets` context.
    expect(text).not.toContain("secrets.");
    expect(
      [...text.matchAll(/\$\{\{\s*([^}]+?)\s*\}\}/g)].map((m) => m[1]),
    ).toEqual(["github.token"]);
  });

  it("holds no database credential and no service role key", () => {
    for (const forbidden of [
      "DATABASE_URL",
      "MIGRATION_DATABASE_URL",
      "SUPABASE_POOLER_URL",
      "ROLODECK_INGEST_DATABASE_URL",
      "SUPABASE_SECRET_KEY",
      "SERVICE_ROLE",
      "VERCEL_TOKEN",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("checks out, installs, and runs one npm script — no logic in the YAML", () => {
    expect(runs).toEqual(["npm ci", CATCH_UP_SCRIPT]);

    expect(job.steps.map((step) => step.uses).filter(Boolean)).toEqual([
      "actions/checkout@v6",
      "actions/setup-node@v5",
    ]);
  });

  it("hands the job token to the one step that needs it, and to no other", () => {
    expect(
      job.steps
        .filter((step) => step.env?.["GITHUB_TOKEN"] !== undefined)
        .map((step) => step.run?.trim()),
    ).toEqual([CATCH_UP_SCRIPT]);

    expect(
      job.steps.find((step) => step.run?.trim() === CATCH_UP_SCRIPT)?.env,
    ).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
  });

  it("bounds its own runtime, since it runs every 15 minutes", () => {
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(15);
  });

  it("is the only workflow that runs the catch-up script", () => {
    const holders = readdirSync(WORKFLOW_DIRECTORY)
      .filter((name) => /\.ya?ml$/.test(name))
      .filter((name) => read(name).includes("deploy:catch-up"));

    expect(holders).toEqual([FILE]);
  });

  it("leaves deploy.yml's own triggers alone", () => {
    // The catch-up adds a path to production; it does not change the one that already works.
    // ADR 0014's `main`-only guards live in that file and are what make a dispatched run as safe
    // as a push run, so a change here that needed an edit there would be the wrong change.
    const deploy = z
      .object({
        on: z.object({
          push: z.object({ branches: z.array(z.string()) }),
          workflow_dispatch: z.unknown(),
        }),
      })
      .parse(parse(read("deploy.yml")));

    expect(deploy.on.push.branches).toEqual(["main"]);
    expect(deploy.on.workflow_dispatch).toBeDefined();
  });
});
