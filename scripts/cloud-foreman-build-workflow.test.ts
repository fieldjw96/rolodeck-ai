// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import {
  ALLOWED_TOOLS,
  JOB_TIMEOUT_MINUTES,
  RUN_TIMEOUT_MINUTES,
} from "../lib/foreman/config";

/**
 * Ticket #496: the cloud backup build's guarantees, asserted against the file itself, the way
 * `production-smoke-workflow.test.ts` asserts the scheduled smoke test's.
 *
 * The workflow is the one part of this Ticket that cannot be exercised locally — it runs a
 * scheduled agent against the live queue — so the properties that make it safe are checked here:
 * one slot, a bounded job, a single secret, the Claude GitHub App's identity rather than
 * `GITHUB_TOKEN`, and a settle step that runs even when the job is cancelled.
 */

const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const read = (name: string): string =>
  readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

const FILE = "cloud-foreman-build.yml";

const stringMap = z.record(z.string(), z.string());

const stepSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  uses: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  env: stringMap.optional(),
  "continue-on-error": z.unknown().optional(),
});

const workflowSchema = z.object({
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })).min(1),
    issues: z.object({ types: z.array(z.string()) }),
    workflow_dispatch: z.unknown(),
  }),
  permissions: z.record(z.string(), z.string()),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  env: stringMap,
  jobs: z.record(
    z.string(),
    z.object({
      if: z.string(),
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
type Step = z.infer<typeof stepSchema>;

function step(id: string): Step {
  const found = job.steps.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`no step with id "${id}"`);
  return found;
}

/** Every `secrets.NAME` reference in the file's text. */
function secretNames(source: string): string[] {
  return [...source.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]!);
}

describe("the cloud backup build workflow", () => {
  it("has exactly one job", () => {
    expect(jobs).toHaveLength(1);
  });

  it("runs every fifteen minutes, on a new label, and on demand, and on nothing else", () => {
    expect(workflow.on).toEqual({
      schedule: [{ cron: "*/15 * * * *" }],
      issues: { types: ["labeled"] },
      workflow_dispatch: {},
    });
  });

  it("ignores a label event that is not status:ready", () => {
    expect(job.if).toContain("github.event_name != 'issues'");
    expect(job.if).toContain("github.event.label.name == 'status:ready'");
  });

  it("lets only one cloud build run at a time, and never cancels one that is running", () => {
    expect(workflow.concurrency).toEqual({
      group: "cloud-foreman-build",
      "cancel-in-progress": false,
    });
  });

  it("bounds the job above the laptop's own Run timeout", () => {
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job["timeout-minutes"]).toBe(JOB_TIMEOUT_MINUTES);
    expect(job["timeout-minutes"]).toBeGreaterThan(RUN_TIMEOUT_MINUTES);
  });

  it("names the base branch once, as workflow env, so the prompt and the branch agree", () => {
    expect(workflow.env).toEqual({ BASE_BRANCH: "main" });
  });

  it("cannot push as GITHUB_TOKEN, and can exchange an OIDC token for the App's", () => {
    expect(workflow.permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "read",
      "id-token": "write",
    });
  });

  it("runs the steps in order: checkout, credentials, setup_node, install, pick, branch, build, settle, report", () => {
    expect(job.steps.map((s) => s.id)).toEqual([
      "checkout",
      "credentials",
      "setup_node",
      "install",
      "pick",
      "branch",
      "build",
      "settle",
      "report",
    ]);
  });

  it("checks out the full history, because the Run pushes from this checkout", () => {
    expect(step("checkout").uses).toBe("actions/checkout@v6");
    expect(step("checkout").with).toEqual({
      // Ticket #524: with the default, the checkout leaves this job's `GITHUB_TOKEN` behind as a
      // git credential that overrides the App token in the `origin` URL, and every push inside
      // the session is refused because this job has `contents: read`.
      "persist-credentials": false,
      "fetch-depth": 0,
    });
  });

  it("refuses to build if git holds a credential the Run cannot push with", () => {
    const credentials = step("credentials");
    expect(credentials.uses).toBeUndefined();
    expect(credentials.if).toBeUndefined();
    expect(credentials["continue-on-error"]).toBeUndefined();
    expect(credentials.run ?? "").toContain("extraheader");
    expect(credentials.run ?? "").toContain("exit 1");
    // Before anything is claimed, so a credential that comes back costs a red run rather than one
    // of a Ticket's two attempts.
    expect(job.steps.indexOf(credentials)).toBeLessThan(
      job.steps.indexOf(step("pick")),
    );
  });

  it("picks and claims through the tested script, with only the workflow's own token", () => {
    const pick = step("pick");
    expect(pick.run).toBe("npm run foreman:cloud-build -- pick");
    expect(pick.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    expect(pick.if).toBeUndefined();
    expect(pick["continue-on-error"]).toBeUndefined();
  });

  it("puts the checkout on the Ticket's branch before the agent starts", () => {
    const branch = step("branch");
    expect(branch.if).toBe("steps.pick.outputs.number != ''");
    expect(branch.env).toEqual({ BRANCH: "${{ steps.pick.outputs.branch }}" });
    expect(branch.run).toBe('git checkout -B "$BRANCH" "origin/$BASE_BRANCH"');
    expect(job.steps.indexOf(branch)).toBeLessThan(
      job.steps.indexOf(step("build")),
    );
  });

  it("builds with claude-code-action, as the Claude GitHub App rather than GITHUB_TOKEN", () => {
    const build = step("build");
    expect(build.uses).toBe("anthropics/claude-code-action@v1");
    expect(build.if).toBe("steps.pick.outputs.number != ''");
    // The question is whether a pull request appeared, which the settle step asks GitHub.
    expect(build["continue-on-error"]).toBe(true);
    expect(build.with?.["claude_code_oauth_token"]).toBe(
      "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    );
    // No github_token input: that is what makes its pull request start CI.
    expect(build.with).not.toHaveProperty("github_token");
  });

  it("hands the agent the picker's own prompt, model and tool list", () => {
    const build = step("build");
    expect(build.with?.["prompt"]).toBe("${{ steps.pick.outputs.prompt }}");
    const args = String(build.with?.["claude_args"] ?? "");
    expect(args).toContain("--model ${{ steps.pick.outputs.model }}");
    expect(args).toContain(
      '--allowedTools "${{ steps.pick.outputs.allowed_tools }}"',
    );
  });

  it("allows the tools foreman allows, minus PowerShell", () => {
    expect(ALLOWED_TOOLS.split(",")).toEqual([
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "WebFetch",
      "TodoWrite",
      "Task",
      "Bash",
    ]);
    expect(ALLOWED_TOOLS).not.toContain("PowerShell");
  });

  it("settles even when the job was cancelled or timed out", () => {
    const settle = step("settle");
    expect(settle.if).toBe("always() && steps.pick.outputs.number != ''");
    expect(settle.run).toBe("npm run foreman:cloud-build -- settle");
    expect(settle.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      TICKET_NUMBER: "${{ steps.pick.outputs.number }}",
      TICKET_BRANCH: "${{ steps.pick.outputs.branch }}",
      RUN_STARTED_AT: "${{ steps.pick.outputs.started_at }}",
      JOB_STATUS: "${{ job.status }}",
      RUN_URL:
        "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}",
      EXECUTION_FILE: "${{ steps.build.outputs.execution_file }}",
    });
  });

  it("reports through env rather than expanding anything into a shell", () => {
    const report = step("report");
    expect(report.if).toBe("always()");
    expect(report.run ?? "").not.toContain("${{");
    expect(report.env?.["TICKET_NUMBER"]).toBe(
      "${{ steps.pick.outputs.number }}",
    );
  });

  it("puts the settle step's diagnosis on the run page", () => {
    // Ticket #524: runs 48644870153 and 48648750285 each ended `success` with three permission
    // denials and no pull request, and the run page said only that the Ticket had gone back to
    // status:ready. The diagnosis is those facts, where they can be read without a rerun.
    expect(step("report").env?.["DIAGNOSIS"]).toBe(
      "${{ steps.settle.outputs.diagnosis }}",
    );
    expect(step("report").run ?? "").toContain("$DIAGNOSIS");
  });

  it("names no secret but the OAuth token every other agent workflow here already uses", () => {
    expect([...new Set(secretNames(text))]).toEqual([
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]);
  });

  it("holds no database credential and no service role key", () => {
    for (const forbidden of [
      "DATABASE_URL",
      "MIGRATION_DATABASE_URL",
      "SUPABASE_POOLER_URL",
      "ROLODECK_INGEST_DATABASE_URL",
      "SERVICE_ROLE",
      "VERCEL_TOKEN",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("is the only workflow that runs the cloud build script", () => {
    const files = readdirSync(WORKFLOW_DIRECTORY).filter((name) =>
      /\.ya?ml$/.test(name),
    );
    const holders = files.filter((name) =>
      read(name).includes("foreman:cloud-build"),
    );
    expect(holders).toEqual([FILE]);
  });
});
