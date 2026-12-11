import { describe, expect, it } from "vitest";

import {
  LOAD_ERROR_MESSAGE as DIARY_PAGE_LOAD_ERROR_MESSAGE,
  LOADING_DIARY_MESSAGE as DIARY_PAGE_LOADING_MESSAGE,
} from "../../app/(app)/diary/diary";
import {
  LOAD_ERROR_MESSAGE as NEWS_PAGE_LOAD_ERROR_MESSAGE,
  LOADING_NEWS_MESSAGE as NEWS_PAGE_LOADING_MESSAGE,
} from "../../app/(app)/news/news";
import {
  EMPTY_FILTERS_MESSAGE as SEARCH_PAGE_EMPTY_FILTERS_MESSAGE,
  LOAD_ERROR_MESSAGE as SEARCH_PAGE_LOAD_ERROR_MESSAGE,
  LOADING_SEARCH_MESSAGE as SEARCH_PAGE_LOADING_MESSAGE,
} from "../../app/(app)/search/search";
import {
  LOAD_ERROR_MESSAGE as SETTINGS_PAGE_LOAD_ERROR_MESSAGE,
  LOADING_SETTINGS_MESSAGE as SETTINGS_PAGE_LOADING_MESSAGE,
} from "../../app/(app)/settings/settings";
import {
  DIARY_LOAD_ERROR_MESSAGE,
  DIARY_LOADING_MESSAGE,
  NEWS_LOAD_ERROR_MESSAGE,
  NEWS_LOADING_MESSAGE,
  SEARCH_EMPTY_FILTERS_MESSAGE,
  SEARCH_LOAD_ERROR_MESSAGE,
  SEARCH_LOADING_MESSAGE,
  SETTINGS_LOAD_ERROR_MESSAGE,
  SETTINGS_LOADING_MESSAGE,
} from "./copy";

// Unlike the page modules themselves, this file is plain TypeScript with no CSS module
// import, so `scripts/smoke.ts` (under `tsx`) and a Playwright spec can both import it. What
// keeps it from drifting away from the pages is this test, run only here, under Vitest, where
// a "use client" component's CSS module import resolves.
describe("lib/smoke/copy", () => {
  it("matches News's load-error copy", () => {
    expect(NEWS_LOAD_ERROR_MESSAGE).toBe(NEWS_PAGE_LOAD_ERROR_MESSAGE);
  });

  it("matches News's loading copy", () => {
    expect(NEWS_LOADING_MESSAGE).toBe(NEWS_PAGE_LOADING_MESSAGE);
  });

  it("matches the Diary's load-error copy", () => {
    expect(DIARY_LOAD_ERROR_MESSAGE).toBe(DIARY_PAGE_LOAD_ERROR_MESSAGE);
  });

  it("matches the Diary's loading copy", () => {
    expect(DIARY_LOADING_MESSAGE).toBe(DIARY_PAGE_LOADING_MESSAGE);
  });

  it("matches Search's load-error copy", () => {
    expect(SEARCH_LOAD_ERROR_MESSAGE).toBe(SEARCH_PAGE_LOAD_ERROR_MESSAGE);
  });

  it("matches Search's loading copy", () => {
    expect(SEARCH_LOADING_MESSAGE).toBe(SEARCH_PAGE_LOADING_MESSAGE);
  });

  it("matches Search's empty-filters copy", () => {
    expect(SEARCH_EMPTY_FILTERS_MESSAGE).toBe(
      SEARCH_PAGE_EMPTY_FILTERS_MESSAGE,
    );
  });

  it("matches Settings's load-error copy", () => {
    expect(SETTINGS_LOAD_ERROR_MESSAGE).toBe(SETTINGS_PAGE_LOAD_ERROR_MESSAGE);
  });

  it("matches Settings's loading copy", () => {
    expect(SETTINGS_LOADING_MESSAGE).toBe(SETTINGS_PAGE_LOADING_MESSAGE);
  });
});
