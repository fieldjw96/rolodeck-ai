// @vitest-environment node
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
 * Ticket #527: the cloud backup fix's guarantees, asserted against the file itself, the way
 * `cloud-foreman-build-workflow.test.ts` asserts the backup build's.
 *
 * The workflow is the one part of this Ticket that cannot be exercised locally — it runs a
 * scheduled agent against the live queue — so the properties that make it safe are checked here:
 * one slot, a bounded job, a single secret, the Claude GitHub App's identity rather than
 * `GITHUB_TOKEN`, a settle job that runs even when the fix was cancelled, and above all that it
 * is started by nothing in the `pull_request` family.
 *
 * It reads whichever of two paths the file is at. `.github/workflows/` is where it belongs and
 * is the only place GitHub runs it from; `.github/workflows-pending/` is where a cloud Run has
 * to leave it, because GitHub refuses a workflow file pushed by a GitHub App installation token
 * that lacks the `workflows` permission, and a cloud Run pushes as that App so its commits start
 * CI. See `.github/workflows-pending/README.md`. When both exist the two must agree, so moving
 * the file into place is a `git mv` and nothing else, and this test becomes a gate on the real
 * workflow the moment it moves.
 */

const INSTALLED = fileURLToPath(
  new URL("../.github/workflows/cloud-foreman-fix.yml", import.meta.url),
);
const PENDING = fileURLToPath(
  new URL(
    "../.github/workflows-pending/cloud-foreman-fix.yml",
    import.meta.url,
  ),
);
const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const installed = existsSync(INSTALLED);
const text = readFileSync(installed ? INSTALLED : PENDING, "utf8");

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

const jobSchema = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  "runs-on": z.string(),
  "timeout-minutes": z.number(),
  permissions: z.record(z.string(), z.string()),
  outputs: stringMap.optional(),
  steps: z.array(stepSchema),
});

const workflowSchema = z.object({
  name: z.string(),
  on: z.object({
    schedule: z.array(z.object({ cron: z.string() })).min(1),
    workflow_run: z.object({
      workflows: z.array(z.string()),
      types: z.array(z.string()),
    }),
    workflow_dispatch: z.object({
      inputs: z.record(z.string(), z.unknown()),
    }),
  }),
  permissions: z.record(z.string(), z.string()),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  jobs: z.record(z.string(), jobSchema),
});

const workflow = workflowSchema.parse(parse(text));
type Step = z.infer<typeof stepSchema>;

function job(id: string): z.infer<typeof jobSchema> {
  const found = workflow.jobs[id];
  if (found === undefined) throw new Error(`no job with id "${id}"`);
  return found;
}

function step(jobId: string, stepId: string): Step {
  const found = job(jobId).steps.find((candidate) => candidate.id === stepId);
  if (found === undefined) {
    throw new Error(`no step "${stepId}" in job "${jobId}"`);
  }
  return found;
}

/** Every `secrets.NAME` reference in the file's text. */
function secretNames(source: string): string[] {
  return [...source.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]!);
}

describe("where the cloud backup fix workflow lives", () => {
  it("is the same file whichever of the two paths it is at", () => {
    if (!installed || !existsSync(PENDING)) return;
    expect(readFileSync(INSTALLED, "utf8")).toBe(readFileSync(PENDING, "utf8"));
  });
});

describe("the cloud backup fix workflow", () => {
  it("has exactly the three jobs the fix path needs", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["select", "fix", "settle"]);
  });

  it("runs every fifteen minutes, on CI and the Gate finishing, and on demand", () => {
    expect(workflow.on.schedule).toEqual([{ cron: "*/15 * * * *" }]);
    expect(workflow.on.workflow_run).toEqual({
      workflows: ["CI", "Claude Review"],
      types: ["completed"],
    });
  });

  // The criterion this Ticket states plainly as a deviation from #497's first one. GitHub runs a
  // pull-request event's workflow from the *head branch* copy of the file, so a review-triggered
  // run would claim Tickets using rules the reviewed branch wrote, and would post its jobs as
  // red checks on the pull request it is deciding about.
  it("is started by nothing in the pull_request family, and by no other event", () => {
    const triggers = Object.keys(workflow.on);
    expect(triggers.sort()).toEqual([
      "schedule",
      "workflow_dispatch",
      "workflow_run",
    ]);
    for (const trigger of triggers) {
      expect(trigger.startsWith("pull_request")).toBe(false);
    }
    expect(triggers).not.toContain("pull_request_review");
    expect(triggers).not.toContain("pull_request_target");
  });

  it("takes a dry_run input that decides and reports without claiming", () => {
    expect(workflow.on.workflow_dispatch.inputs).toHaveProperty("dry_run");
    expect(step("select", "choose").env?.["CLOUD_FIX_DRY_RUN"]).toBe(
      "${{ inputs.dry_run }}",
    );
  });

  it("lets only one cloud fix run at a time, and never cancels one that is running", () => {
    expect(workflow.concurrency).toEqual({
      group: "cloud-foreman-fix",
      "cancel-in-progress": false,
    });
  });

  it("grants nothing by default, so each job has to ask", () => {
    expect(workflow.permissions).toEqual({});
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
});

describe("the select job", () => {
  it("decides through the tested script, with only the workflow's own token", () => {
    const choose = step("select", "choose");
    expect(choose.run).toBe("npm run foreman:cloud-fix -- select");
    expect(choose.env?.["GH_TOKEN"]).toBe("${{ github.token }}");
    expect(choose["continue-on-error"]).toBeUndefined();
  });

  it("checks out main, so the branch being fixed cannot rewrite the claim rules", () => {
    expect(step("select", "checkout").with).toEqual({
      ref: "main",
      "persist-credentials": false,
    });
  });

  it("may label and comment on a Ticket, and read a failing log, and no more", () => {
    expect(job("select").permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "read",
      actions: "read",
    });
  });

  it("hands on everything the fix and the settle jobs read", () => {
    expect(Object.keys(job("select").outputs ?? {})).toEqual([
      "pull_request",
      "issue",
      "branch",
      "base_branch",
      "head_sha",
      "started_at",
      "model",
      "allowed_tools",
      "claim",
      "prompt",
    ]);
  });
});

describe("the fix job", () => {
  it("starts only when the select job built a brief", () => {
    expect(job("fix").if).toBe("needs.select.outputs.prompt != ''");
  });

  it("is bounded above the laptop's own Run timeout", () => {
    expect(job("fix")["timeout-minutes"]).toBe(JOB_TIMEOUT_MINUTES);
    expect(job("fix")["timeout-minutes"]).toBeGreaterThan(RUN_TIMEOUT_MINUTES);
  });

  it("cannot push as GITHUB_TOKEN, and can exchange an OIDC token for the App's", () => {
    expect(job("fix").permissions).toEqual({
      contents: "read",
      "pull-requests": "write",
      issues: "read",
      "id-token": "write",
    });
  });

  it("checks out the pull request's own branch, with no credential left behind", () => {
    // Ticket #524, fixed for the cloud build in #525: a persisted `GITHUB_TOKEN` becomes an http
    // extraheader the App token cannot displace, and every push in the session is refused.
    expect(step("fix", "checkout").with).toEqual({
      ref: "${{ needs.select.outputs.branch }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    });
  });

  it("refuses to fix if git holds a credential the Run cannot push with", () => {
    const credentials = step("fix", "credentials");
    expect(credentials.run ?? "").toContain("extraheader");
    expect(credentials.run ?? "").toContain("exit 1");
    expect(credentials["continue-on-error"]).toBeUndefined();
    expect(job("fix").steps.indexOf(credentials)).toBeLessThan(
      job("fix").steps.indexOf(step("fix", "agent")),
    );
  });

  it("fixes with claude-code-action, as the Claude GitHub App rather than GITHUB_TOKEN", () => {
    const agent = step("fix", "agent");
    expect(agent.uses).toBe("anthropics/claude-code-action@v1");
    expect(agent["continue-on-error"]).toBe(true);
    expect(agent.with?.["claude_code_oauth_token"]).toBe(
      "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    );
    // No github_token input: that is what makes its push start CI.
    expect(agent.with).not.toHaveProperty("github_token");
    expect(agent.with?.["prompt"]).toBe("${{ needs.select.outputs.prompt }}");
    const args = String(agent.with?.["claude_args"] ?? "");
    expect(args).toContain("--model ${{ needs.select.outputs.model }}");
    expect(args).toContain(
      '--allowedTools "${{ needs.select.outputs.allowed_tools }}"',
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
  });
});

describe("the settle job", () => {
  it("runs whatever became of the fix, so no Ticket is left at status:running", () => {
    expect(job("settle").needs).toEqual(["select", "fix"]);
    expect(job("settle").if).toBe(
      "always() && needs.select.outputs.pull_request != ''",
    );
  });

  it("settles through the tested script, telling it how the fix job ended", () => {
    const settle = step("settle", "settle");
    expect(settle.run).toBe("npm run foreman:cloud-fix -- settle");
    expect(settle.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      CLOUD_FIX_PULL_REQUEST: "${{ needs.select.outputs.pull_request }}",
      CLOUD_FIX_ISSUE: "${{ needs.select.outputs.issue }}",
      CLOUD_FIX_HEAD_SHA: "${{ needs.select.outputs.head_sha }}",
      CLOUD_FIX_STARTED_AT: "${{ needs.select.outputs.started_at }}",
      CLOUD_FIX_CLAIM: "${{ needs.select.outputs.claim }}",
      CLOUD_FIX_CONCLUSION: "${{ needs.fix.result }}",
    });
  });

  it("asks for the re-review by dispatching the Gate, never by commenting /review", () => {
    // CLAUDE.md: GitHub raises no workflow run from an event created with the job token, so a
    // `/review` comment posted here would start nothing. `review-catch-up.yml` dispatches for
    // the same reason.
    const rereview = step("settle", "rereview");
    expect(rereview.if).toBe("steps.settle.outputs.request_review == 'true'");
    expect(rereview.run ?? "").toContain("gh workflow run claude-review.yml");
    expect(rereview.run ?? "").toContain('-f pull_request="$PULL_REQUEST"');
    expect(text).not.toContain('--body "/review"');
    expect(job("settle").permissions["actions"]).toBe("write");
  });

  it("expands nothing into a shell, passing the numbers through env instead", () => {
    expect(step("settle", "rereview").run ?? "").not.toContain("${{");
    expect(step("settle", "rereview").env?.["PULL_REQUEST"]).toBe(
      "${{ needs.select.outputs.pull_request }}",
    );
  });
});

describe("the fix script", () => {
  it("is run by this workflow and by no other", () => {
    const files = readdirSync(WORKFLOW_DIRECTORY).filter((name) =>
      /\.ya?ml$/.test(name),
    );
    const holders = files.filter((name) =>
      readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8").includes(
        "foreman:cloud-fix",
      ),
    );
    expect(holders).toEqual(
      installed ? ["cloud-foreman-fix.yml"] : ([] as string[]),
    );
  });
});
