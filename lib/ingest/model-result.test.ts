// @vitest-environment node
import { describe, expect, it } from "vitest";

import { formatModelResultLine, parseModelResult } from "./model-result";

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
  it("pulls out subtype, is_error and num_turns from a sample result JSON", () => {
    expect(parseModelResult(sampleResultJson)).toEqual({
      subtype: "success",
      isError: false,
      numTurns: 7,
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

describe("formatModelResultLine", () => {
  it("names only subtype, is_error, num_turns and the answer count", () => {
    const line = formatModelResultLine(parseModelResult(sampleResultJson), 34);

    expect(line).toBe(
      "model result: subtype=success is_error=false num_turns=7 answers=34",
    );
    expect(line).not.toContain("page text");
    expect(line).not.toContain("company");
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
