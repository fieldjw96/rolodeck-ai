import { describe, expect, it } from "vitest";

import { parseRequestLogEntries, parseRuntimeLogEntries } from "./parse";

describe("parseRuntimeLogEntries", () => {
  it("parses NDJSON, one record per line", () => {
    const text = [
      JSON.stringify({ level: "error", message: "a" }),
      JSON.stringify({ level: "fatal", message: "b" }),
    ].join("\n");

    expect(parseRuntimeLogEntries(text)).toEqual([
      { level: "error", message: "a" },
      { level: "fatal", message: "b" },
    ]);
  });

  it("parses a single JSON array, if the CLI wraps a window's lines in one", () => {
    const text = JSON.stringify([
      { level: "error", message: "a" },
      { level: "error", message: "b" },
    ]);

    expect(parseRuntimeLogEntries(text)).toEqual([
      { level: "error", message: "a" },
      { level: "error", message: "b" },
    ]);
  });

  it("skips a line that is not valid JSON, rather than failing the whole summary", () => {
    const text = [
      JSON.stringify({ level: "error", message: "a" }),
      "not json",
      JSON.stringify({ level: "error", message: "b" }),
    ].join("\n");

    expect(parseRuntimeLogEntries(text)).toEqual([
      { level: "error", message: "a" },
      { level: "error", message: "b" },
    ]);
  });

  it("treats an empty or blank window as zero records", () => {
    expect(parseRuntimeLogEntries("")).toEqual([]);
    expect(parseRuntimeLogEntries("  \n  \n")).toEqual([]);
  });

  it("defaults missing fields rather than refusing the record", () => {
    expect(parseRuntimeLogEntries(JSON.stringify({}))).toEqual([
      { level: "unknown", message: "" },
    ]);
  });
});

describe("parseRequestLogEntries", () => {
  it("parses NDJSON, one record per line", () => {
    const text = [
      JSON.stringify({ requestPath: "/api/a", responseStatusCode: 500 }),
      JSON.stringify({ requestPath: "/api/b", responseStatusCode: 503 }),
    ].join("\n");

    expect(parseRequestLogEntries(text)).toEqual([
      { requestPath: "/api/a", responseStatusCode: 500 },
      { requestPath: "/api/b", responseStatusCode: 503 },
    ]);
  });

  it("skips a record whose field has the wrong shape", () => {
    const text = [
      JSON.stringify({ requestPath: "/api/a", responseStatusCode: 500 }),
      JSON.stringify({ requestPath: "/api/b", responseStatusCode: "oops" }),
    ].join("\n");

    expect(parseRequestLogEntries(text)).toEqual([
      { requestPath: "/api/a", responseStatusCode: 500 },
    ]);
  });
});
