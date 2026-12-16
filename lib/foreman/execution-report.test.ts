import { describe, expect, it } from "vitest";

import {
  MAX_FINAL_MESSAGE,
  redactCredentials,
  summariseExecution,
} from "./execution-report";

/**
 * Ticket #524. The shapes here are the ones `claude-code-action@v1` actually writes: an array of
 * SDK messages whose last `result` entry carries the fields the run page never showed. Runs
 * 48644870153 and 48648750285 are the fixtures that matter — `"subtype": "success"` with three
 * permission denials and no pull request — because reading those two facts off a run page is what
 * this exists for.
 */

const resultOf = (overrides: Record<string, unknown> = {}): unknown => ({
  type: "result",
  subtype: "success",
  is_error: false,
  duration_ms: 764_703,
  num_turns: 85,
  total_cost_usd: 3.0183646,
  permission_denials_count: 3,
  result: "I have pushed the branch and opened the pull request.",
  ...overrides,
});

const session = (...entries: unknown[]): string => JSON.stringify(entries);

describe("summarising a session's execution output", () => {
  it("reports how run 48644870153 ended, in the terms its own log used", () => {
    const lines = summariseExecution(
      session({ type: "system", subtype: "init" }, resultOf()),
    );

    expect(lines[0]).toBe(
      "Session result: `success`, is_error `false`, 85 turns, in 12m 45s.",
    );
    expect(lines[1]).toBe("Permission denials: 3.");
    expect(lines[2]).toBe(
      "Final message: I have pushed the branch and opened the pull request.",
    );
  });

  it("names the denied tools when the session reports them, not just the count", () => {
    const lines = summariseExecution(
      session(
        resultOf({
          permission_denials: [
            { tool_name: "Bash", tool_input: { command: "git push" } },
            { tool_name: "BashOutput" },
            { tool_name: "Bash" },
          ],
        }),
      ),
    );

    expect(lines[1]).toBe("Permission denials: 3 — Bash (2), BashOutput (1).");
  });

  it("repeats nothing of a denial but the tool's name", () => {
    const lines = summariseExecution(
      session(
        resultOf({
          permission_denials: [
            { tool_name: "Bash", tool_input: { command: "cat ~/.netrc" } },
          ],
        }),
      ),
    );

    expect(lines.join("\n")).not.toContain(".netrc");
  });

  it("falls back to counting the denials when only the list is there", () => {
    const lines = summariseExecution(
      session(
        resultOf({
          permission_denials_count: undefined,
          permission_denials: [{ tool_name: "WebSearch" }],
        }),
      ),
    );

    expect(lines[1]).toBe("Permission denials: 1 — WebSearch (1).");
  });

  it("says so when a session reported no denials at all", () => {
    const lines = summariseExecution(
      session(resultOf({ permission_denials_count: undefined })),
    );

    expect(lines[1]).toBe("Permission denials: not reported by this session.");
  });

  it("reads the last result message when a session wrote several", () => {
    const lines = summariseExecution(
      session(
        resultOf({ subtype: "error_max_turns", result: "first" }),
        resultOf({ subtype: "success", result: "second" }),
      ),
    );

    expect(lines[0]).toContain("`success`");
    expect(lines[2]).toBe("Final message: second");
  });

  it("keeps the report to one line each when a field is missing", () => {
    const lines = summariseExecution(session({ type: "result" }));

    expect(lines).toEqual([
      "Session result: the result message named neither an ending nor a turn count.",
      "Permission denials: not reported by this session.",
      "Final message: the result message carried none.",
    ]);
  });

  it("collapses a multi-line final message onto one line and truncates a long one", () => {
    const lines = summariseExecution(
      session(resultOf({ result: `${"a".repeat(2000)}\n\nmore` })),
    );

    const message = lines[2] ?? "";
    expect(message).not.toContain("\n");
    expect(message).toHaveLength(
      "Final message: ".length + MAX_FINAL_MESSAGE + 3,
    );
    expect(message.endsWith("...")).toBe(true);
  });

  it("says the session's last words were empty rather than printing nothing", () => {
    const lines = summariseExecution(session(resultOf({ result: "   " })));

    expect(lines[2]).toBe(
      "Final message: the session's final message was empty",
    );
  });

  it("reports an absent execution file rather than guessing", () => {
    expect(summariseExecution(null)).toEqual([
      "The Claude step left no execution output to read, so how the session ended is not recorded.",
    ]);
    expect(summariseExecution("  ")).toEqual(summariseExecution(null));
  });

  it("says the result message changed shape rather than reading an earlier one", () => {
    const lines = summariseExecution(
      session(
        resultOf({ subtype: "error_during_execution", result: "earlier" }),
        resultOf({ num_turns: "eighty-five" }),
      ),
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("is not the shape this reads");
    expect(lines[0]).toContain("num_turns");
    expect(lines[0]).not.toContain("earlier");
  });

  it("reports output it cannot parse, and output that holds no result", () => {
    expect(summariseExecution("not json")[0]).toContain("could not be parsed");
    expect(summariseExecution('{"type":"result"}')[0]).toContain(
      "not a JSON array",
    );
    expect(summariseExecution(session({ type: "system" }))[0]).toContain(
      "holds no result message in its 1 entries",
    );
  });
});

describe("redacting a credential from the session's last words", () => {
  it("redacts every GitHub token shape, and an Anthropic key", () => {
    const text = [
      `ghp_${"A".repeat(36)}`,
      `ghs_${"b".repeat(36)}`,
      `github_pat_${"C1".repeat(20)}`,
      `sk-ant-${"d".repeat(40)}`,
    ].join(" ");

    expect(redactCredentials(text)).toBe(
      "[redacted] [redacted] [redacted] [redacted]",
    );
  });

  it("redacts a JWT, which is the shape an OIDC token has", () => {
    const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}`;

    expect(redactCredentials(`token=${jwt}`)).toBe("token=[redacted]");
  });

  it("redacts the credentials in a remote URL, keeping the host readable", () => {
    expect(
      redactCredentials(
        "git push https://x-access-token:ghs_secretsecret@github.com/fieldjw96/rolodeck-ai.git",
      ),
    ).toBe("git push https://***:***@github.com/fieldjw96/rolodeck-ai.git");
  });

  it("leaves ordinary text, and a plain URL, alone", () => {
    const text =
      "Pushed ticket/524 to https://github.com/fieldjw96/rolodeck-ai and opened PR #525.";

    expect(redactCredentials(text)).toBe(text);
  });
});
