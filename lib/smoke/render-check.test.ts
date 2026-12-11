import { describe, expect, it } from "vitest";

import { EMPTY_RESULTS_MESSAGE } from "../../app/(app)/search/search";
import { decideRenderCheck } from "./render-check";

const base = {
  path: "/search",
  expectedPath: "/search",
  body: "",
  loadErrorMessage: "Couldn't search the Catalogue.",
  loadingMessage: "Searching…",
};

describe("decideRenderCheck", () => {
  it("fails on a wrong path, naming both paths", () => {
    expect(() => decideRenderCheck({ ...base, path: "/login" })).toThrow(
      /landed on \/login, expected \/search/,
    );
  });

  it("fails when the body still carries the load-error copy", () => {
    expect(() =>
      decideRenderCheck({
        ...base,
        body: "Couldn't search the Catalogue. Check your connection.",
      }),
    ).toThrow(/could not load/);
  });

  it("fails when the body is still on its loading copy", () => {
    expect(() =>
      decideRenderCheck({
        ...base,
        body: "Searching… Reading matching Company Profiles.",
      }),
    ).toThrow(/loading state after 2s/);
  });

  it("fails on Search when the empty-filters copy is still showing", () => {
    expect(() =>
      decideRenderCheck({
        ...base,
        body: "Pick a Sector or a Stage to search the Catalogue.",
        emptyFiltersMessage:
          "Pick a Sector or a Stage to search the Catalogue.",
      }),
    ).toThrow(/URL filter never started the fetch/);
  });

  it("passes a healthy render", () => {
    expect(decideRenderCheck({ ...base, body: "Acme Inc. AI / ML Seed" })).toBe(
      "rendered",
    );
  });

  it("passes Search's designed no-results state", () => {
    expect(
      decideRenderCheck({
        ...base,
        body: EMPTY_RESULTS_MESSAGE,
        emptyFiltersMessage:
          "Pick a Sector or a Stage to search the Catalogue.",
      }),
    ).toBe("rendered");
  });

  it("passes Settings, which never checks for empty-filters copy", () => {
    expect(
      decideRenderCheck({
        path: "/settings",
        expectedPath: "/settings",
        body: "Sectors Excluded sectors Stages Area Save",
        loadErrorMessage: "Couldn't load your preferences.",
        loadingMessage: "Loading your preferences…",
      }),
    ).toBe("rendered");
  });
});
