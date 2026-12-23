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
 *
 * Ticket #548: a single retry still ended with zero answers on 21 and 22 Dec 2026, so the
 * workflow now bounds itself at 3 model passes in total (the first, plus at most 2 retries),
 * each gated on the previous pass having written zero answer files, and the logging step
 * describes every pass that ran, not only the last.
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

const MODEL_PASS_STEP_IDS = ["model", "model_2", "model_3"] as const;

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

  it("allows at most 3 model passes in total", () => {
    for (const id of MODEL_PASS_STEP_IDS) {
      const pass = step(id);
      expect(pass.uses).toBe("anthropics/claude-code-action@v1");
      expect(pass["continue-on-error"]).toBe(true);
    }
    expect(job.steps.some((s) => s.id === "model_4")).toBe(false);
  });

  it("only runs the first pass when gather wrote at least one page", () => {
    expect(step("model").if).toBe("steps.gather.outputs.pages != '0'");
  });

  it("only retries while the previous pass wrote zero answers and pages were gathered", () => {
    const retry2 = step("model_2");
    expect(retry2.if).toContain("steps.gather.outputs.pages != '0'");
    expect(retry2.if).toContain("steps.answers_1.outputs.count == '0'");

    const retry3 = step("model_3");
    expect(retry3.if).toContain("steps.gather.outputs.pages != '0'");
    expect(retry3.if).toContain("steps.answers_2.outputs.count == '0'");
  });

  it("recounts answers after every pass that could have run", () => {
    expect(step("answers_1").if).toContain("steps.gather.outputs.pages != '0'");

    const answers2 = step("answers_2");
    expect(answers2.if).toContain("steps.gather.outputs.pages != '0'");
    expect(answers2.if).toContain("steps.answers_1.outputs.count == '0'");

    const answers3 = step("answers_3");
    expect(answers3.if).toContain("steps.gather.outputs.pages != '0'");
    expect(answers3.if).toContain("steps.answers_2.outputs.count == '0'");
  });

  it("logs every pass that ran, labelled by pass number", () => {
    const log = job.steps.find((s) => s.name === "Log why the model stopped");
    expect(log?.env?.MODEL_EXECUTION_FILE_1).toContain(
      "steps.model.outputs.execution_file",
    );
    expect(log?.env?.MODEL_ANSWER_COUNT_1).toContain(
      "steps.answers_1.outputs.count",
    );
    expect(log?.env?.MODEL_EXECUTION_FILE_2).toContain(
      "steps.model_2.outputs.execution_file",
    );
    expect(log?.env?.MODEL_ANSWER_COUNT_2).toContain(
      "steps.answers_2.outputs.count",
    );
    expect(log?.env?.MODEL_EXECUTION_FILE_3).toContain(
      "steps.model_3.outputs.execution_file",
    );
    expect(log?.env?.MODEL_ANSWER_COUNT_3).toContain(
      "steps.answers_3.outputs.count",
    );
  });
});
