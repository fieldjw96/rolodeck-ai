// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  readScoutReply,
  wouldDuplicateToday,
} from "./cloud-foreman-scout-apply";

/**
 * Ticket #498: `readScoutReply` is the one piece of the apply step that is not a straight port
 * from `fieldjw96/foreman` — the laptop Scout's answer is read from its own log file, the cloud
 * Scout's from `anthropics/claude-code-action@v1`'s execution log, a JSON array of Claude Agent
 * SDK messages. These tests pin down what that file can look like and what each shape means.
 *
 * `wouldDuplicateToday` is the recheck this file's own top comment describes: the same
 * already-filed-today question `cloud-foreman-scout-check.ts` asks before the Scout starts,
 * asked again right before writing, so a laptop Scout that finishes mid-run is still caught.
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

describe("wouldDuplicateToday", () => {
  const environment = {
    GITHUB_TOKEN: "token",
    GITHUB_REPOSITORY: "test/repo",
    GITHUB_API_URL: "https://api.github.com",
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("is true when a Pitch was filed today while the Scout was running", async () => {
    global.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify([
            {
              labels: ["pitch"],
              body: "no marker",
              created_at: "2026-12-07T15:00:00Z",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ) as unknown as typeof fetch;

    // 2026-12-07T15:00:00Z is Pacific morning on 2026-12-07 (PST, UTC-8).
    expect(await wouldDuplicateToday(environment, "2026-12-07")).toBe(true);
  });

  it("is false when no Pitch has landed yet", async () => {
    global.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof fetch;

    expect(await wouldDuplicateToday(environment, "2026-12-07")).toBe(false);
  });
});
