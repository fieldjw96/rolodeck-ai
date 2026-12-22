// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * Ticket #533: the model step must read and write inside the checkout. Paths under `/tmp`
 * are outside Claude Code's working directory, which produced stop-early runs with
 * `subtype=success`, a handful of turns, and zero answer files.
 */

const WORKFLOW_PATH = fileURLToPath(
  new URL("../.github/workflows/ingest-team-pages.yml", import.meta.url),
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
  jobs: z.record(
    z.string(),
    z.object({
      env: z.record(z.string(), z.string()).optional(),
      steps: z.array(stepSchema),
    }),
  ),
});

const workflow = workflowSchema.parse(parse(text));
const job = Object.values(workflow.jobs)[0]!;

function step(id: string): z.infer<typeof stepSchema> {
  const found = job.steps.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no step with id "${id}"`);
  return found;
}

describe("the team-pages ingest workflow", () => {
  it("keeps TEAM_PAGES_DIR inside the checkout, not under /tmp", () => {
    expect(job.env?.TEAM_PAGES_DIR).toBe("${{ github.workspace }}/.team-pages");
    expect(text).not.toMatch(/TEAM_PAGES_DIR:\s*\/tmp\//);
  });

  it("points the model prompt at TEAM_PAGES_DIR and requires Glob-then-every-file", () => {
    const prompt = String(step("model").with?.prompt ?? "");
    expect(prompt).toContain("${{ env.TEAM_PAGES_DIR }}/pages/");
    expect(prompt).toContain("${{ env.TEAM_PAGES_DIR }}/answers/");
    expect(prompt).toMatch(/First Glob/i);
    expect(prompt).toMatch(/every file/i);
    expect(prompt).not.toContain("/tmp/team-pages");
  });

  it("retries the model once when the first pass wrote zero answers", () => {
    const retry = step("model_retry");
    expect(retry.uses).toBe("anthropics/claude-code-action@v1");
    expect(retry.if).toContain("steps.answers.outputs.count == '0'");
    expect(retry["continue-on-error"]).toBe(true);
  });

  it("logs the latest model execution file after any retry", () => {
    const log = job.steps.find((s) => s.name === "Log why the model stopped");
    expect(log?.env?.MODEL_EXECUTION_FILE).toContain(
      "steps.model_retry.outputs.execution_file",
    );
    expect(log?.env?.MODEL_EXECUTION_FILE).toContain(
      "steps.model.outputs.execution_file",
    );
  });
});
