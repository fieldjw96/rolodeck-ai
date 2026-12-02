import { describe, expect, it } from "vitest";

import { parseRequestLogEntries, parseRuntimeLogEntries } from "./parse";
import {
  formatRuntimeErrorsMarkdown,
  hasRuntimeErrors,
  summariseRuntimeErrors,
} from "./summary";

const WINDOW = {
  start: new Date("2026-12-01T10:00:00Z"),
  end: new Date("2026-12-01T11:00:00Z"),
};

describe("summariseRuntimeErrors", () => {
  it("counts errors and 5xx requests, and reports the window", () => {
    const runtimeEntries = parseRuntimeLogEntries(
      [
        JSON.stringify({ level: "error", message: "database unreachable" }),
        JSON.stringify({ level: "fatal", message: "out of memory" }),
      ].join("\n"),
    );
    const requestEntries = parseRequestLogEntries(
      [
        JSON.stringify({
          requestPath: "/api/profiles",
          responseStatusCode: 500,
        }),
        JSON.stringify({
          requestPath: "/api/profiles",
          responseStatusCode: 500,
        }),
        JSON.stringify({ requestPath: "/api/news", responseStatusCode: 502 }),
      ].join("\n"),
    );

    const summary = summariseRuntimeErrors(
      runtimeEntries,
      requestEntries,
      WINDOW,
    );

    expect(summary.errorCount).toBe(2);
    expect(summary.requestCount).toBe(3);
    expect(summary.windowStart).toBe("2026-12-01T10:00:00.000Z");
    expect(summary.windowEnd).toBe("2026-12-01T11:00:00.000Z");
    expect(summary.levelCounts).toEqual([
      { level: "error", count: 1 },
      { level: "fatal", count: 1 },
    ]);
    expect(summary.routeCounts).toEqual([
      { path: "/api/profiles", httpStatus: 500, count: 2 },
      { path: "/api/news", httpStatus: 502, count: 1 },
    ]);
    expect(hasRuntimeErrors(summary)).toBe(true);
  });

  it("strips a query string from a route before counting it", () => {
    const requestEntries = parseRequestLogEntries(
      JSON.stringify({
        requestPath: "/auth/callback?code=abc123&state=xyz",
        responseStatusCode: 500,
      }),
    );

    const summary = summariseRuntimeErrors([], requestEntries, WINDOW);
    expect(summary.routeCounts).toEqual([
      { path: "/auth/callback", httpStatus: 500, count: 1 },
    ]);
  });

  it("is clean when both windows are empty", () => {
    const summary = summariseRuntimeErrors([], [], WINDOW);
    expect(summary.errorCount).toBe(0);
    expect(summary.requestCount).toBe(0);
    expect(summary.levelCounts).toEqual([]);
    expect(summary.routeCounts).toEqual([]);
    expect(summary.sampleMessages).toEqual([]);
    expect(hasRuntimeErrors(summary)).toBe(false);
  });
});

describe("formatRuntimeErrorsMarkdown", () => {
  it("never carries an email, a user id, or a ?code= callback value", () => {
    const runtimeEntries = parseRuntimeLogEntries(
      [
        JSON.stringify({
          level: "error",
          message:
            "sign-in failed for jane.doe@example.com " +
            "(user 3fa85f64-5717-4562-b3fc-2c963f66afa6)",
        }),
      ].join("\n"),
    );
    const requestEntries = parseRequestLogEntries(
      [
        JSON.stringify({
          requestPath: "/auth/callback?code=abc123&state=xyz",
          responseStatusCode: 500,
        }),
        JSON.stringify({
          requestPath: "/api/profiles?user=jane.doe@example.com",
          responseStatusCode: 502,
        }),
      ].join("\n"),
    );

    const summary = summariseRuntimeErrors(
      runtimeEntries,
      requestEntries,
      WINDOW,
    );
    const markdown = formatRuntimeErrorsMarkdown(summary);

    expect(markdown).not.toContain("jane.doe@example.com");
    expect(markdown).not.toContain("3fa85f64-5717-4562-b3fc-2c963f66afa6");
    expect(markdown).not.toContain("code=abc123");
    expect(markdown).not.toContain("?");
    expect(markdown).toContain("[email]");
    expect(markdown).toContain("[id]");
    expect(markdown).toContain("2026-12-01T10:00:00.000Z");
    expect(markdown).toContain("2026-12-01T11:00:00.000Z");
  });

  it("reports a clean window with zero counts and no tables", () => {
    const summary = summariseRuntimeErrors([], [], WINDOW);
    const markdown = formatRuntimeErrorsMarkdown(summary);

    expect(markdown).toContain("0 error-or-fatal runtime log line(s)");
    expect(markdown).toContain("0 5xx request(s)");
    expect(markdown).not.toContain("|");
  });

  it("caps sample messages, deduplicates them, and truncates a long one", () => {
    const longMessage = "x".repeat(300);
    const runtimeEntries = parseRuntimeLogEntries(
      [
        JSON.stringify({ level: "error", message: "repeated failure" }),
        JSON.stringify({ level: "error", message: "repeated failure" }),
        JSON.stringify({ level: "error", message: longMessage }),
        JSON.stringify({ level: "error", message: "failure two" }),
        JSON.stringify({ level: "error", message: "failure three" }),
        JSON.stringify({ level: "error", message: "failure four" }),
        JSON.stringify({ level: "error", message: "failure five" }),
      ].join("\n"),
    );

    const summary = summariseRuntimeErrors(runtimeEntries, [], WINDOW);
    expect(summary.sampleMessages).toHaveLength(5);
    expect(
      summary.sampleMessages.filter((m) => m === "repeated failure"),
    ).toHaveLength(1);
    expect(summary.sampleMessages.some((m) => m.endsWith("…"))).toBe(true);
    for (const message of summary.sampleMessages) {
      expect(message.length).toBeLessThanOrEqual(201);
    }
  });
});
