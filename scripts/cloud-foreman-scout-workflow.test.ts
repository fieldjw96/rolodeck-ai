// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Ticket #498: the properties that make the cloud Scout a safe backup rather than a second
 * supervisor, asserted against the file itself, the way `production-smoke-workflow.test.ts`
 * asserts its own workflow's.
 */

const WORKFLOW_PATH = fileURLToPath(
  new URL("../.github/workflows/cloud-foreman-scout.yml", import.meta.url),
);
const text = readFileSync(WORKFLOW_PATH, "utf8");

const stepSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  uses: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  "continue-on-error": z.unknown().optional(),
});

const workflowSchema = z.object({
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })).length(2),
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

const workflow = workflowSchema.parse(parse(text));
const jobs = Object.values(workflow.jobs);
const job = jobs[0]!;

function step(id: string): z.infer<typeof stepSchema> {
  const found = job.steps.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no step with id "${id}"`);
  return found;
}

/** Every `secrets.NAME` reference in the file's text. */
function secretNames(): string[] {
  return [...text.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]!);
}

describe("the cloud Scout workflow", () => {
  it("has exactly one job", () => {
    expect(jobs).toHaveLength(1);
  });

  it("is scheduled at 13:00 Pacific on both sides of daylight saving, Mondays and Thursdays, and supports workflow_dispatch", () => {
    expect(workflow.on.schedule).toEqual([
      { cron: "0 21 * * 1,4" },
      { cron: "0 20 * * 1,4" },
    ]);
    expect(workflow.on.workflow_dispatch).toEqual({});
  });

  it("asks for reading the repository, writing issues, and reading pull requests, and nothing else", () => {
    expect(workflow.permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "read",
    });
  });

  it("has its own concurrency group so overlapping runs do not race", () => {
    expect(workflow.concurrency).toEqual({
      group: "cloud-foreman-scout",
      "cancel-in-progress": false,
    });
  });

  it("runs the steps in order: checkout, setup-node, install, hour_gate, already_filed, scout, apply", () => {
    expect(job.steps.map((s) => s.id ?? "(unnamed)")).toEqual([
      "(unnamed)",
      "(unnamed)",
      "(unnamed)",
      "hour_gate",
      "already_filed",
      "scout",
      "apply",
    ]);
  });

  it("gates already_filed, scout and apply on the hour check, and scout and apply also on not having already filed", () => {
    expect(step("already_filed").if).toBe(
      "steps.hour_gate.outputs.proceed == 'true'",
    );
    expect(step("scout").if).toBe(
      "steps.hour_gate.outputs.proceed == 'true' && steps.already_filed.outputs.already_filed != 'true'",
    );
    expect(step("apply").if).toBe(
      "steps.hour_gate.outputs.proceed == 'true' && steps.already_filed.outputs.already_filed != 'true'",
    );
  });

  it("runs the Scout on claude-opus-5 with read-only tools and no github_token input", () => {
    const scout = step("scout");
    expect(scout.uses).toBe("anthropics/claude-code-action@v1");
    expect(scout.with?.["github_token"]).toBeUndefined();
    expect(scout.with?.["claude_code_oauth_token"]).toBe(
      "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    );
    // The prompt comes from the already_filed step's own output, built by the ported
    // `buildScoutPrompt`, rather than being hand-written here where nothing would catch it
    // drifting from the laptop Scout's real prompt.
    expect(scout.with?.["prompt"]).toBe(
      "${{ steps.already_filed.outputs.prompt }}",
    );

    const args = String(scout.with?.["claude_args"] ?? "");
    expect(args).toContain("--model claude-opus-5");
    expect(args).toMatch(/--allowedTools\s+"[^"]*"/);
    const allowed = /--allowedTools\s+"([^"]*)"/.exec(args)?.[1] ?? "";
    for (const forbidden of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
      expect(allowed.split(",")).not.toContain(forbidden);
    }
    for (const required of [
      "Read",
      "Glob",
      "Grep",
      "WebFetch",
      "WebSearch",
      "Bash(gh issue list:*)",
      "Bash(gh issue view:*)",
      "Bash(gh pr list:*)",
      "Bash(gh pr view:*)",
      "Bash(git log:*)",
      "Bash(git show:*)",
    ]) {
      expect(allowed.split(",")).toContain(required);
    }
  });

  it("gives the Scout step continue-on-error, so a crash does not fail the job before apply runs", () => {
    expect(step("scout")["continue-on-error"]).toBe(true);
  });

  it("names no secret beyond CLAUDE_CODE_OAUTH_TOKEN anywhere in the file", () => {
    expect([...new Set(secretNames())]).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("passes the apply step the Scout's execution file and the Pacific date from hour_gate", () => {
    const apply = step("apply");
    expect(apply.env?.["EXECUTION_FILE"]).toBe(
      "${{ steps.scout.outputs.execution_file }}",
    );
    expect(apply.env?.["PACIFIC_DATE"]).toBe(
      "${{ steps.hour_gate.outputs.date }}",
    );
  });
});
