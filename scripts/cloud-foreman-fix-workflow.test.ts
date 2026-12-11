// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { BACKUP_DELAY_MINUTES } from "../lib/cloud-foreman/fix";

/**
 * Ticket #497: the cloud fix backup's guarantees, asserted against the workflow file itself,
 * the way `production-smoke-workflow.test.ts` asserts the scheduled smoke test's.
 *
 * Three of them are worth holding here rather than trusting to a comment. The sweep decides
 * with the code on `main`, so a pull request cannot edit the rules that claim its own Ticket.
 * The agent step names no `github_token`, which is the whole reason its pushes start CI. And
 * the Ticket is settled whatever became of the agent, because a Ticket left at
 * `status:running` is one both hosts leave alone for ever.
 */

const WORKFLOW_DIRECTORY = fileURLToPath(
  new URL("../.github/workflows/", import.meta.url),
);

const read = (name: string): string =>
  readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

const FILE = "cloud-foreman-fix.yml";
const text = read(FILE);

const stringMap = z.record(z.string(), z.string());

const stepSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string().optional(),
  uses: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  env: stringMap.optional(),
  "continue-on-error": z.unknown().optional(),
});

const jobSchema = z.looseObject({
  if: z.string().optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  "runs-on": z.string(),
  "timeout-minutes": z.number(),
  permissions: stringMap,
  outputs: stringMap.optional(),
  steps: z.array(stepSchema),
});

const workflowSchema = z.looseObject({
  name: z.string(),
  on: z.looseObject({
    schedule: z.array(z.object({ cron: z.string() })).min(1),
    workflow_run: z.looseObject({
      workflows: z.array(z.string()),
      types: z.array(z.string()),
    }),
    workflow_dispatch: z.unknown(),
  }),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  permissions: z.record(z.string(), z.string()),
  jobs: z.record(z.string(), jobSchema),
});

const workflow = workflowSchema.parse(parse(text));

type Step = z.infer<typeof stepSchema>;
type Job = z.infer<typeof jobSchema>;

function job(id: string): Job {
  const found = workflow.jobs[id];
  if (found === undefined) throw new Error(`no job with id "${id}"`);
  return found;
}

function step(jobId: string, stepId: string): Step {
  const found = job(jobId).steps.find((s) => s.id === stepId);
  if (found === undefined)
    throw new Error(`no step "${stepId}" in job "${jobId}"`);
  return found;
}

function checkout(jobId: string): Step {
  const found = job(jobId).steps.find((s) =>
    s.uses?.startsWith("actions/checkout"),
  );
  if (found === undefined) throw new Error(`job "${jobId}" checks nothing out`);
  return found;
}

describe("the cloud fix workflow's triggers", () => {
  it("sweeps on a schedule, more often than the wait it is enforcing", () => {
    expect(workflow.on.schedule).toEqual([{ cron: "*/15 * * * *" }]);
    const everyMinutes = Number(
      /^\*\/(\d+) /.exec(workflow.on.schedule[0]!.cron)?.[1] ?? "0",
    );
    expect(everyMinutes).toBeGreaterThan(0);
    expect(everyMinutes).toBeLessThan(BACKUP_DELAY_MINUTES);
  });

  it("also wakes when CI finishes and when the Gate posts its verdict", () => {
    expect(workflow.on.workflow_run.workflows).toEqual(["CI", "Claude Review"]);
    expect(workflow.on.workflow_run.types).toEqual(["completed"]);
  });

  it("names the two workflows it waits on exactly as those files name themselves", () => {
    const nameOf = (file: string): string =>
      z.looseObject({ name: z.string() }).parse(parse(read(file))).name;
    expect(workflow.on.workflow_run.workflows).toContain(nameOf("ci.yml"));
    expect(workflow.on.workflow_run.workflows).toContain(
      nameOf("claude-review.yml"),
    );
  });

  it("can be run by hand, with a dry run that claims nothing", () => {
    const dispatch = z
      .looseObject({
        inputs: z.looseObject({
          dry_run: z.looseObject({ type: z.string(), default: z.boolean() }),
        }),
      })
      .parse(workflow.on.workflow_dispatch);
    expect(dispatch.inputs.dry_run.type).toBe("boolean");
    expect(dispatch.inputs.dry_run.default).toBe(false);
    expect(step("select", "choose").env?.CLOUD_FIX_DRY_RUN).toBe(
      "${{ inputs.dry_run }}",
    );
  });

  // The sweep must run the default branch's copy of this file, because that is the copy whose
  // rules are not editable by the branch whose Ticket it claims — and because a job of it that
  // went red on a pull request would be a red check both Foremen read as "this needs a fix".
  // Every trigger above starts from the default branch; a pull-request event does not, which
  // is why `pull_request_review` is not among them. See the comment in the workflow.
  it("is triggered by nothing that runs the reviewed branch's own copy of it", () => {
    expect(Object.keys(workflow.on).sort()).toEqual([
      "schedule",
      "workflow_dispatch",
      "workflow_run",
    ]);
    for (const event of [
      "pull_request",
      "pull_request_review",
      "pull_request_target",
      "push",
      "issue_comment",
    ]) {
      expect(Object.keys(workflow.on)).not.toContain(event);
    }
  });
});

describe("the cloud fix workflow's shape", () => {
  it("queues rather than piles up, and never cancels a fix part-way", () => {
    expect(workflow.concurrency).toEqual({
      group: "cloud-foreman-fix",
      "cancel-in-progress": false,
    });
  });

  it("grants nothing at the top level, leaving each job to ask", () => {
    expect(workflow.permissions).toEqual({});
  });

  it("has exactly the three jobs: select, fix, settle", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["select", "fix", "settle"]);
  });

  it("names no secret but the one the review Gate already uses", () => {
    const named = [
      ...new Set([...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]!)),
    ];
    expect(named).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("names no database credential, in any form", () => {
    for (const credential of [
      "MIGRATION_DATABASE_URL",
      "SUPABASE_POOLER_URL",
      "DATABASE_URL",
      "ROLODECK_INGEST_DATABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
      "VERCEL_TOKEN",
    ]) {
      expect(text).not.toContain(credential);
    }
  });
});

describe("the select job", () => {
  it("decides with the code on main, whatever event woke it", () => {
    expect(checkout("select").with?.ref).toBe("main");
    expect(checkout("settle").with?.ref).toBe("main");
  });

  it("asks only for reading the repository, writing the Ticket, and reading logs", () => {
    expect(job("select").permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "read",
      actions: "read",
    });
  });

  it("holds no secret at all: the sweep itself needs none", () => {
    expect(JSON.stringify(job("select"))).not.toContain("secrets.");
  });

  it("runs the tested script rather than deciding anything in a run block", () => {
    expect(step("select", "choose").run).toBe("npm run foreman:fix:select");
    const runs = job("select")
      .steps.map((s) => s.run)
      .filter((r): r is string => r !== undefined);
    // The only other `run:` in the job is the install.
    expect(runs).toEqual([
      "npm ci --no-audit --no-fund",
      "npm run foreman:fix:select",
    ]);
  });

  it("hands the fix job everything it needs, including the head commit to compare against", () => {
    expect(Object.keys(job("select").outputs ?? {}).sort()).toEqual(
      [
        "base_branch",
        "branch",
        "head_sha",
        "issue",
        "prompt",
        "pull_request",
        "started_at",
      ].sort(),
    );
  });

  it("is bounded, so a hanging gh call cannot hold the concurrency group", () => {
    expect(job("select")["timeout-minutes"]).toBe(10);
  });
});

describe("the fix job", () => {
  it("does not run at all without the prompt the select job builds", () => {
    expect(job("fix").if).toBe("needs.select.outputs.prompt != ''");
  });

  it("is guarded on the prompt where settle is guarded on the number, so a half-made claim still settles", () => {
    expect(job("fix").if).not.toContain("pull_request");
    expect(job("settle").if).toContain(
      "needs.select.outputs.pull_request != ''",
    );
  });

  it("checks out the pull request's own branch, with the history a merge needs", () => {
    const step = checkout("fix");
    expect(step.with?.ref).toBe("${{ needs.select.outputs.branch }}");
    expect(step.with?.["fetch-depth"]).toBe(0);
  });

  it("leaves no GITHUB_TOKEN in git's config, whose pushes would start no CI", () => {
    expect(checkout("fix").with?.["persist-credentials"]).toBe(false);
  });

  it("runs claude-code-action with the OAuth token and no github_token", () => {
    const agent = job("fix").steps.find((s) =>
      s.uses?.startsWith("anthropics/claude-code-action"),
    );
    expect(agent?.uses).toBe("anthropics/claude-code-action@v1");
    expect(agent?.with?.claude_code_oauth_token).toBe(
      "${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
    );
    expect(Object.keys(agent?.with ?? {})).not.toContain("github_token");
  });

  it("can exchange its own identity for the App's, which is what that depends on", () => {
    expect(job("fix").permissions["id-token"]).toBe("write");
    expect(job("fix").permissions.contents).toBe("write");
  });

  it("gives the agent the prompt the select job built, and nothing it made up itself", () => {
    const agent = job("fix").steps.find((s) =>
      s.uses?.startsWith("anthropics/claude-code-action"),
    );
    expect(agent?.with?.prompt).toBe("${{ needs.select.outputs.prompt }}");
  });

  it("lets the agent step fail without that becoming the answer", () => {
    const agent = job("fix").steps.find((s) =>
      s.uses?.startsWith("anthropics/claude-code-action"),
    );
    expect(agent?.["continue-on-error"]).toBe(true);
  });

  it("is reaped on Foreman's own timeout rather than running all day", () => {
    expect(job("fix")["timeout-minutes"]).toBe(45);
  });

  it("opens no second pull request: it has no step that creates one", () => {
    expect(text).not.toContain("gh pr create");
    expect(text).not.toContain("peter-evans/create-pull-request");
  });

  it("merges nothing itself", () => {
    expect(text).not.toContain("gh pr merge");
  });
});

describe("the settle job", () => {
  it("runs whatever became of the fix, so no Ticket is left at status:running", () => {
    expect(job("settle").if).toBe(
      "always() && needs.select.outputs.pull_request != ''",
    );
    expect(job("settle").needs).toEqual(["select", "fix"]);
  });

  it("passes the fix job's own result through, as the script's four conclusions", () => {
    expect(step("settle", "settle").env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      CLOUD_FIX_PULL_REQUEST: "${{ needs.select.outputs.pull_request }}",
      CLOUD_FIX_ISSUE: "${{ needs.select.outputs.issue }}",
      CLOUD_FIX_HEAD_SHA: "${{ needs.select.outputs.head_sha }}",
      CLOUD_FIX_STARTED_AT: "${{ needs.select.outputs.started_at }}",
      CLOUD_FIX_CONCLUSION: "${{ needs.fix.result }}",
    });
    expect(step("settle", "settle").run).toBe("npm run foreman:fix:settle");
  });

  it("asks for a fresh review with a body that is exactly /review", () => {
    const rereview = step("settle", "rereview");
    expect(rereview.run).toBe(
      'gh pr comment "$PULL_REQUEST" --repo "$GITHUB_REPOSITORY" --body "/review"',
    );
    expect(rereview.if).toBe("steps.settle.outputs.request_review == 'true'");
  });

  it("asks only for writing the Ticket and the pull request", () => {
    expect(job("settle").permissions).toEqual({
      contents: "read",
      issues: "write",
      "pull-requests": "write",
    });
  });
});
