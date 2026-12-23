// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
  formatModelResultLine,
  formatToolCallSummary,
  parseModelResult,
  summarizeModelFinalMessage,
  summarizeToolCalls,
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

/**
 * A fuller session: two tool calls that succeed, one that errors, and a final assistant turn
 * with a `stop_reason`. Modeled on the real SDK shape — assistant messages carry `tool_use`
 * content blocks, user messages carry the matching `tool_result` blocks.
 */
const sessionWithToolCallsJson = JSON.stringify([
  { type: "system", subtype: "init", session_id: "abc" },
  {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "toolu_1",
          name: "Glob",
          input: { pattern: "*.txt" },
        },
      ],
      stop_reason: null,
    },
  },
  {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: "a/path/to/a/company/page.txt",
          is_error: false,
        },
      ],
    },
  },
  {
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "toolu_2", name: "Read", input: {} },
        { type: "tool_use", id: "toolu_3", name: "Write", input: {} },
      ],
      stop_reason: null,
    },
  },
  {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_2",
          content: "a company's page text",
          is_error: false,
        },
        {
          type: "tool_result",
          tool_use_id: "toolu_3",
          content: "permission denied: path outside working directory",
          is_error: true,
        },
      ],
    },
  },
  {
    type: "assistant",
    message: {
      content: [{ type: "text", text: "Done reading a company's page." }],
      stop_reason: "end_turn",
    },
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 6,
    result: "Done reading a company's page.",
  },
]);

describe("parseModelResult", () => {
  it("pulls out subtype, is_error, num_turns and the final message from a sample result JSON", () => {
    const result = parseModelResult(sampleResultJson);

    expect(result?.subtype).toBe("success");
    expect(result?.isError).toBe(false);
    expect(result?.numTurns).toBe(7);
    expect(result?.finalMessage).toBe("a company's page text and its name");
  });

  it("finds the result message in newline-delimited JSON too", () => {
    const ndjson = [
      '{"type":"system","subtype":"init"}',
      '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":120}',
    ].join("\n");
    const result = parseModelResult(ndjson);

    expect(result?.subtype).toBe("error_max_turns");
    expect(result?.isError).toBe(true);
    expect(result?.numTurns).toBe(120);
    expect(result?.finalMessage).toBeUndefined();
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

  it("folds tool-call counts into the summary", () => {
    const result = parseModelResult(sessionWithToolCallsJson);

    expect(result?.toolCalls).toEqual({
      counts: { Glob: 1, Read: 1, Write: 1 },
      toolErrorCount: 1,
      stopReason: "end_turn",
    });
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

describe("summarizeToolCalls", () => {
  it("counts tool_use blocks by name and tool_result errors from a sample execution file", () => {
    expect(summarizeToolCalls(sessionWithToolCallsJson)).toEqual({
      counts: { Glob: 1, Read: 1, Write: 1 },
      toolErrorCount: 1,
      stopReason: "end_turn",
    });
  });

  it("is empty, not guessed, when the file holds no tool-call messages", () => {
    expect(summarizeToolCalls(sampleResultJson)).toEqual({
      counts: {},
      toolErrorCount: 0,
      stopReason: undefined,
    });
    expect(summarizeToolCalls(undefined)).toEqual({
      counts: {},
      toolErrorCount: 0,
      stopReason: undefined,
    });
    expect(summarizeToolCalls("not json at all")).toEqual({
      counts: {},
      toolErrorCount: 0,
      stopReason: undefined,
    });
  });
});

describe("formatToolCallSummary", () => {
  it("formats counts by name, sorted, plus the error count and stop reason", () => {
    expect(
      formatToolCallSummary({
        counts: { Write: 1, Glob: 1, Read: 1 },
        toolErrorCount: 1,
        stopReason: "end_turn",
      }),
    ).toBe("Glob=1 Read=1 Write=1 tool_errors=1 stop_reason=end_turn");
  });

  it("omits the stop reason when none was found", () => {
    expect(
      formatToolCallSummary({
        counts: { Read: 2 },
        toolErrorCount: 0,
        stopReason: undefined,
      }),
    ).toBe("Read=2 tool_errors=0");
  });

  it("prints 'tool calls unavailable' rather than a count of zero", () => {
    expect(
      formatToolCallSummary({
        counts: {},
        toolErrorCount: 0,
        stopReason: undefined,
      }),
    ).toBe("tool calls unavailable");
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

  it("adds a signals line and a tool-call line when answers are zero", () => {
    const line = formatModelResultLine(
      parseModelResult(sessionWithToolCallsJson),
      0,
    );

    expect(line).toBe(
      "model result: subtype=success is_error=false num_turns=6 answers=0\n" +
        "model final (answers=0): present chars=30 signals=none\n" +
        "model tool calls (answers=0): Glob=1 Read=1 Write=1 tool_errors=1 stop_reason=end_turn",
    );
    expect(line).not.toContain("company");
    expect(line).not.toContain("page text");
    expect(line).not.toContain("path.txt");
    expect(line).not.toContain("permission denied");
  });

  it("prints 'tool calls unavailable' when the file carried no tool-call messages", () => {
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
        "model final (answers=0): present chars=50 signals=no_files\n" +
        "model tool calls (answers=0): tool calls unavailable",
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
        "model final (answers=0): (none)\n" +
        "model tool calls (answers=0): tool calls unavailable",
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
