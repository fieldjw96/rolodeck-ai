// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readScoutReply } from "./cloud-foreman-scout-apply";

/**
 * Ticket #498: `readScoutReply` is the one piece of the apply step that is not a straight port
 * from `fieldjw96/foreman` — the laptop Scout's answer is read from its own log file, the cloud
 * Scout's from `anthropics/claude-code-action@v1`'s execution log, a JSON array of Claude Agent
 * SDK messages. These tests pin down what that file can look like and what each shape means.
 */

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function executionFile(messages: unknown[]): string {
  dir = mkdtempSync(join(tmpdir(), "cloud-foreman-scout-"));
  const file = join(dir, "execution.json");
  writeFileSync(file, JSON.stringify(messages));
  return file;
}

describe("readScoutReply", () => {
  it("returns the result message's text on a successful run", () => {
    const file = executionFile([
      { type: "system", subtype: "init" },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "thinking out loud" }] },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "<<<PITCHES\n[]\nPITCHES>>>",
      },
    ]);
    expect(readScoutReply(file)).toBe("<<<PITCHES\n[]\nPITCHES>>>");
  });

  it("uses the last result message when more than one is present", () => {
    const file = executionFile([
      { type: "result", subtype: "success", is_error: false, result: "first" },
      { type: "result", subtype: "success", is_error: false, result: "second" },
    ]);
    expect(readScoutReply(file)).toBe("second");
  });

  it("returns empty text for a run that ended in error", () => {
    const file = executionFile([
      { type: "result", subtype: "error_max_turns", is_error: true },
    ]);
    expect(readScoutReply(file)).toBe("");
  });

  it("returns empty text when the result message is marked an error despite subtype success", () => {
    const file = executionFile([
      { type: "result", subtype: "success", is_error: true, result: "partial" },
    ]);
    expect(readScoutReply(file)).toBe("");
  });

  it("returns empty text when there is no result message at all", () => {
    const file = executionFile([
      { type: "assistant", message: { content: [] } },
    ]);
    expect(readScoutReply(file)).toBe("");
  });

  it("returns empty text for an empty path, a missing file, or unparsable JSON", () => {
    expect(readScoutReply("")).toBe("");
    expect(readScoutReply(join(tmpdir(), "does-not-exist-498.json"))).toBe("");

    dir = mkdtempSync(join(tmpdir(), "cloud-foreman-scout-"));
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "not json");
    expect(readScoutReply(bad)).toBe("");
  });
});
