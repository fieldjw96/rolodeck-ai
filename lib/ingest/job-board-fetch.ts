import type { LinkedBoardProvider } from "../../db/opening-input";
import { ACCELERATOR_USER_AGENT } from "./accelerator-fetch";
import { createThrottle, type Throttle } from "./throttle";

/**
 * The one module that asks a job board for its postings. Everything that reads the answer is
 * `job-postings.ts`, which is pure and tested offline against committed captures; everything
 * that reads a company's own site is `team-page-fetch.ts`. See docs/adr/0029.
 *
 * Three documented, unauthenticated endpoints, each named below and in docs/ingest.md's
 * "Open roles" section with its documentation URL and its `robots.txt` position. Unlike
 * `team-page-fetch.ts` this does not fetch `robots.txt` per run, for the reason every other
 * fetching module here gives: these are three hosts chosen by hand, not whatever host a
 * Company Profile names, so each one's position is read once by a person and written down.
 *
 * - `api.ashbyhq.com` serves no `robots.txt` at all (401), which RFC 9309 2.3.1.3 reads as
 *   allowing everything.
 * - `boards-api.greenhouse.io` disallows `/embed/` and nothing else; the path used here is
 *   `/v1/boards/<board>/jobs`.
 * - `api.lever.co` sets `Allow: /` with `Crawl-delay: 1`, which the one request a second below
 *   obeys.
 *
 * One request a second per host and the same honest `User-Agent` the other Sources send, naming
 * this project. A board that 404s is an answer — the board is gone — and not a failure.
 */

export const JOB_BOARD_USER_AGENT = ACCELERATOR_USER_AGENT;

const REQUESTS_PER_HOST_PER_SECOND = 1;
const RATE_WINDOW_MS = 1_000;

/** Long enough for a board with hundreds of postings; short enough not to stall a run. */
const REQUEST_TIMEOUT_MS = 20_000;

/** No board's list of postings is larger than this; a bigger body is a shape change. */
const MAX_BODY_LENGTH = 20_000_000;

/**
 * Each provider's documented endpoint for a whole board's open postings. The board name is
 * encoded rather than interpolated raw: it comes from a link on somebody else's page, so it is
 * hostile input even after `jobBoardFromHtml` has held it to a slug.
 */
export function boardApiUrl(
  provider: LinkedBoardProvider,
  board: string,
): string {
  const name = encodeURIComponent(board);

  switch (provider) {
    case "ashby":
      return `https://api.ashbyhq.com/posting-api/job-board/${name}`;
    case "greenhouse":
      return `https://boards-api.greenhouse.io/v1/boards/${name}/jobs`;
    case "lever":
      return `https://api.lever.co/v0/postings/${name}?mode=json`;
  }
}

export type BoardResponse =
  /** The parsed JSON body, unvalidated: `parseJobBoard` is what validates it. */
  | { readonly kind: "body"; readonly url: string; readonly body: unknown }
  /** The board answered 404: it has been renamed, taken down, or was never this company's. */
  | { readonly kind: "gone"; readonly url: string }
  | { readonly kind: "failed"; readonly url: string; readonly reason: string };

export type JobBoardClient = {
  /**
   * One board's postings. Never throws for anything the board did: an error status, a body that
   * is not JSON or an unreachable host is an answer, so one company cannot end a run.
   */
  readonly get: (
    provider: LinkedBoardProvider,
    board: string,
  ) => Promise<BoardResponse>;
};

export type JobBoardClientOptions = {
  readonly fetch?: typeof globalThis.fetch;
  /** Injectable so a test can build a throttle against a clock it holds. */
  readonly createThrottleFor?: (host: string) => Throttle;
};

export function createJobBoardClient({
  fetch = globalThis.fetch,
  createThrottleFor = () =>
    createThrottle({
      limit: REQUESTS_PER_HOST_PER_SECOND,
      windowMs: RATE_WINDOW_MS,
    }),
}: JobBoardClientOptions = {}): JobBoardClient {
  const throttles = new Map<string, Throttle>();

  const throttleFor = (host: string): Throttle => {
    let throttle = throttles.get(host);
    if (throttle === undefined) {
      throttle = createThrottleFor(host);
      throttles.set(host, throttle);
    }
    return throttle;
  };

  return {
    get: async (provider, board) => {
      const url = boardApiUrl(provider, board);
      await throttleFor(new URL(url).host).acquire();

      let response: Response;
      try {
        response = await fetch(url, {
          headers: {
            "User-Agent": JOB_BOARD_USER_AGENT,
            Accept: "application/json",
          },
          // Followed by hand nowhere: these are three documented JSON endpoints, so a redirect
          // is a shape change to look at rather than a hop to follow.
          redirect: "manual",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        return {
          kind: "failed",
          url,
          reason: `could not be reached: ${error instanceof Error ? error.message : String(error)}`,
        };
      }

      if (response.status === 404) {
        return { kind: "gone", url };
      }

      if (!response.ok) {
        return { kind: "failed", url, reason: `answered ${response.status}` };
      }

      const text = await response.text();

      if (text.length > MAX_BODY_LENGTH) {
        return {
          kind: "failed",
          url,
          reason: `answered ${text.length} bytes, more than this reads`,
        };
      }

      try {
        return { kind: "body", url, body: JSON.parse(text) as unknown };
      } catch (error) {
        return {
          kind: "failed",
          url,
          reason: `answered something that is not JSON: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  };
}
