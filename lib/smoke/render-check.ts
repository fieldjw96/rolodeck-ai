import { describeWrongPath } from "./options";

/**
 * What `scripts/smoke.ts` has in hand after it loads a page and waits: where it landed, what
 * the page's own text says, and the copy that names that page's error and loading states.
 */
export type RenderCheckInput = {
  /** The path actually landed on, read off `page.url()`. */
  path: string;
  /** The path this check asked for. */
  expectedPath: string;
  /** The page's flattened text, as `textOf` in `scripts/smoke.ts` reads it. */
  body: string;
  loadErrorMessage: string;
  loadingMessage: string;
  /**
   * Search only: the copy shown until a Sector or a Stage is picked. Its continued presence
   * after the check's own wait means the URL's filter never started a fetch, which would
   * otherwise pass this check while quietly searching nothing.
   */
  emptyFiltersMessage?: string;
};

/**
 * The pass/fail decision shared by the Search and Settings smoke checks, pulled out of
 * `scripts/smoke.ts` so it can be unit tested without a browser — the same reason
 * `describeWrongPath` lives in `lib/smoke/options.ts` rather than inline. Returns the detail a
 * passing check reports; throws the one-line error a failing one reports.
 */
export function decideRenderCheck(input: RenderCheckInput): string {
  const {
    path,
    expectedPath,
    body,
    loadErrorMessage,
    loadingMessage,
    emptyFiltersMessage,
  } = input;

  if (path !== expectedPath) {
    throw new Error(describeWrongPath(path, expectedPath));
  }

  if (body.includes(loadErrorMessage)) {
    throw new Error(`reported it could not load: "${loadErrorMessage}"`);
  }

  if (body.includes(loadingMessage)) {
    throw new Error(`still on its loading state after 2s: "${loadingMessage}"`);
  }

  if (emptyFiltersMessage !== undefined && body.includes(emptyFiltersMessage)) {
    throw new Error(
      `still showing "${emptyFiltersMessage}": the URL filter never started the fetch`,
    );
  }

  return "rendered";
}
