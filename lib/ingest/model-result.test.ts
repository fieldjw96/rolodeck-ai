// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  formatModelResultLine,
  parseModelResult,
  summarizeModelFinalMessage,
} from "./model-result";

/**
 * `anthropics/claude-code-action`'s execution output file, as it would actually be written: an
 * init message, some assistant turns, then the result. Only the result message matters here.
 */
const sampleResultJson = JSON.stringify([
  { type: "system", subtype: "init", session_id: "abc" },
  {
    type: "assistant",
    message: { content: [{ type: "text", text: "a company's page text" }] },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 7,
    result: "a company's page text and its name",
    total_cost_usd: 0.12,
  },
]);

describe("parseModelResult", () => {
  it("pulls out subtype, is_error, num_turns and the final message from a sample result JSON", () => {
    expect(parseModelResult(sampleResultJson)).toEqual({
      subtype: "success",
      isError: false,
      numTurns: 7,
      finalMessage: "a company's page text and its name",
    });
  });

  it("finds the result message in newline-delimited JSON too", () => {
    const ndjson = [
      '{"type":"system","subtype":"init"}',
      '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":120}',
    ].join("\n");

    expect(parseModelResult(ndjson)).toEqual({
      subtype: "error_max_turns",
      isError: true,
      numTurns: 120,
      finalMessage: undefined,
    });
  });

  it("is null for a missing file", () => {
    expect(parseModelResult(undefined)).toBeNull();
  });

  it("is null for content that is not JSON", () => {
    expect(parseModelResult("not json at all")).toBeNull();
  });

  it("is null for JSON that holds no result message", () => {
    expect(
      parseModelResult(JSON.stringify([{ type: "system", subtype: "init" }])),
    ).toBeNull();
  });
});

describe("summarizeModelFinalMessage", () => {
  it("never returns the reply text, only presence, length and fixed signals", () => {
    const summary = summarizeModelFinalMessage(
      "Acme Corp's page names no founders; Glob found no files under pages/",
    );

    expect(summary).toBe("present chars=68 signals=no_files");
    expect(summary).not.toContain("Acme");
    expect(summary).not.toContain("founders");
    expect(summary).not.toContain("pages/");
  });

  it("names path_denied and error when those shapes appear", () => {
    expect(
      summarizeModelFinalMessage(
        "Write failed: path is outside the working directory",
      ),
    ).toBe("present chars=51 signals=path_denied,error");
  });

  it("reports none or empty without inventing signals", () => {
    expect(summarizeModelFinalMessage(undefined)).toBe("(none)");
    expect(summarizeModelFinalMessage("   \n  ")).toBe("empty");
    expect(summarizeModelFinalMessage("Processed what I could.")).toBe(
      "present chars=23 signals=none",
    );
  });
});

describe("formatModelResultLine", () => {
  it("names only subtype, is_error, num_turns and the answer count when answers exist", () => {
    const line = formatModelResultLine(parseModelResult(sampleResultJson), 34);

    expect(line).toBe(
      "model result: subtype=success is_error=false num_turns=7 answers=34",
    );
    expect(line).not.toContain("page text");
    expect(line).not.toContain("company");
  });

  it("adds a signals line when answers are zero, without the reply text", () => {
    const raw = JSON.stringify([
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 6,
        result: "a company's page text and its name; found no files",
      },
    ]);
    const line = formatModelResultLine(parseModelResult(raw), 0);

    expect(line).toBe(
      "model result: subtype=success is_error=false num_turns=6 answers=0\n" +
        "model final (answers=0): present chars=50 signals=no_files",
    );
    expect(line).not.toContain("company");
    expect(line).not.toContain("page text");
  });

  it("says so when answers are zero and the result carried no final message", () => {
    const raw = JSON.stringify([
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 6,
      },
    ]);

    expect(formatModelResultLine(parseModelResult(raw), 0)).toBe(
      "model result: subtype=success is_error=false num_turns=6 answers=0\n" +
        "model final (answers=0): (none)",
    );
  });

  it("prints 'model result unavailable' for a missing or malformed file", () => {
    expect(formatModelResultLine(null, 0)).toBe("model result unavailable");
    expect(formatModelResultLine(parseModelResult(undefined), 0)).toBe(
      "model result unavailable",
    );
    expect(formatModelResultLine(parseModelResult("{ broken"), 0)).toBe(
      "model result unavailable",
    );
  });
});
