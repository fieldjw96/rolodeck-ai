/**
 * Copy from `app/(app)/news/news.tsx`, `app/(app)/diary/diary.tsx`,
 * `app/(app)/search/search.tsx` and `app/(app)/settings/settings.tsx`, copied here rather than
 * imported where it is needed: `scripts/smoke.ts` runs under `tsx`, and a Playwright spec runs
 * under Playwright's own test runner, and neither resolves a `"use client"` component's CSS
 * module import. `lib/smoke/copy.test.ts` asserts these stay equal to the real exports, so this
 * copy cannot drift from the pages without a test failing.
 */

export const NEWS_LOAD_ERROR_MESSAGE = "Couldn't load News.";
export const NEWS_LOADING_MESSAGE = "Loading News…";

export const DIARY_LOAD_ERROR_MESSAGE = "Couldn't load the Diary.";
export const DIARY_LOADING_MESSAGE = "Loading the Diary…";

export const SEARCH_LOAD_ERROR_MESSAGE = "Couldn't search the Catalogue.";
export const SEARCH_LOADING_MESSAGE = "Searching…";

/** Shown until a Sector or a Stage is picked; still present after the wait means the URL's
 * Sector never started a fetch. See `EMPTY_FILTERS_MESSAGE` in `app/(app)/search/search.tsx`. */
export const SEARCH_EMPTY_FILTERS_MESSAGE =
  "Pick a Sector or a Stage to search the Catalogue.";

export const SETTINGS_LOAD_ERROR_MESSAGE = "Couldn't load your preferences.";
export const SETTINGS_LOADING_MESSAGE = "Loading your preferences…";
