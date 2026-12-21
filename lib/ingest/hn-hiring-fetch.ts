import { ACCELERATOR_USER_AGENT } from "./accelerator-fetch";
import { createThrottle, type Throttle } from "./throttle";

/**
 * The one module that asks `hn.algolia.com` for the monthly "Who is hiring?" thread. Reading the
 * answers is `hn-hiring.ts`, which is pure and tested offline against committed captures — the
 * same split `job-board-fetch.ts` makes for the three board APIs. See docs/adr/0037.
 *
 * **Two requests a run, and no more.** One `search_by_date` to find the latest thread, one
 * `items/<id>` to read it. A monthly cadence and two requests is the smallest ask this Source
 * can be made of, which is the point: the thread is one story and everything in it comes back in
 * one response.
 *
 * **The API is public and takes no key**, and `hn.algolia.com/robots.txt` returns 404, which RFC
 * 9309 2.3.1.3 reads as allowing everything — read by hand on 2026-12-18, as every other
 * hand-chosen host's position here is. Both facts are already relied on by News's search of
 * Hacker News history (docs/adr/0018) and by Launch HN (docs/adr/0023), which read the same API;
 * this adds no new host and no new credential.
 *
 * One request a second per host and the same honest `User-Agent` naming this project that every
 * other Source sends.
 */

export const HN_HIRING_USER_AGENT = ACCELERATOR_USER_AGENT;

const REQUESTS_PER_HOST_PER_SECOND = 1;
const RATE_WINDOW_MS = 1_000;

/** The thread's own response is some 450 KB of comments; generous, but not open-ended. */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * A thread far larger than any that has been posted — December 2026's was 454 KB — so a body
 * past this is a shape change rather than a busy month.
 */
const MAX_BODY_LENGTH = 20_000_000;

export type HnHiringClient = {
  /**
   * The response body as JSON, throttled and identified, and not yet validated: `hn-hiring.ts`
   * is what validates it. Throws on any non-2xx, an over-long body, or a body that is not JSON —
   * this Source has exactly one input, so there is nothing for a failure to cost but the run.
   */
  readonly get: (url: string) => Promise<unknown>;
};

export type HnHiringClientOptions = {
  readonly fetch?: typeof globalThis.fetch;
  /** Injectable so a test can build a throttle against a clock it holds. */
  readonly createThrottleFor?: (host: string) => Throttle;
};

export function createHnHiringClient({
  fetch = globalThis.fetch,
  createThrottleFor = () =>
    createThrottle({
      limit: REQUESTS_PER_HOST_PER_SECOND,
      windowMs: RATE_WINDOW_MS,
    }),
}: HnHiringClientOptions = {}): HnHiringClient {
  const throttles = new Map<string, Throttle>();

  const throttleFor = (host: string): Throttle => {
    const existing = throttles.get(host);
    if (existing !== undefined) {
      return existing;
    }

    const throttle = createThrottleFor(host);
    throttles.set(host, throttle);
    return throttle;
  };

  return {
    get: async (url) => {
      await throttleFor(new URL(url).host).acquire();

      const response = await fetch(url, {
        headers: {
          "User-Agent": HN_HIRING_USER_AGENT,
          Accept: "application/json",
        },
        // Not followed by hand: this is a documented JSON API, so a redirect is a shape change
        // to look at rather than a hop to take.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(`${url} answered ${response.status}`);
      }

      const text = await response.text();

      if (text.length > MAX_BODY_LENGTH) {
        throw new Error(
          `${url} answered ${text.length} bytes, more than this reads`,
        );
      }

      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new Error(`${url} answered with a body that is not JSON`);
      }
    },
  };
}
