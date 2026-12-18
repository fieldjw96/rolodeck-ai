// @vitest-environment node
import { describe, expect, it } from "vitest";

import { ACCELERATOR_USER_AGENT } from "./accelerator-fetch";
import { threadItemsUrl, WHO_IS_HIRING_SEARCH_URL } from "./hn-hiring";
import { createHnHiringClient } from "./hn-hiring-fetch";
import type { Throttle } from "./throttle";

/**
 * The one module allowed to ask `hn.algolia.com` for the thread: that it identifies itself, that
 * it waits its turn, and that it refuses an answer rather than handing one on. `fetch` is
 * injected throughout, so nothing here touches the network. See docs/adr/0037.
 */

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type Call = { url: string; init: RequestInit | undefined };

function recordingFetch(responses: Response[]): {
  fetch: typeof globalThis.fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const queue = [...responses];

  return {
    calls,
    fetch: ((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const next = queue.shift();
      return next === undefined
        ? Promise.reject(new Error(`unexpected request to ${url}`))
        : Promise.resolve(next);
    }) as unknown as typeof globalThis.fetch,
  };
}

describe("the Hacker News hiring client", () => {
  it("sends the same honest User-Agent the other Sources send, and asks for JSON", async () => {
    const { fetch, calls } = recordingFetch([json({ hits: [] })]);

    await createHnHiringClient({ fetch }).get(WHO_IS_HIRING_SEARCH_URL);

    expect(calls).toHaveLength(1);
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe(ACCELERATOR_USER_AGENT);
    expect(headers["Accept"]).toBe("application/json");
    expect(ACCELERATOR_USER_AGENT).toMatch(/rolodeck/i);
  });

  it("waits its turn on the host's throttle before every request", async () => {
    const acquired: string[] = [];
    const throttleFor = (host: string): Throttle => ({
      acquire: () => {
        acquired.push(host);
        return Promise.resolve();
      },
    });

    const { fetch } = recordingFetch([
      json({ hits: [] }),
      json({ id: 1, children: [] }),
    ]);

    const client = createHnHiringClient({
      fetch,
      createThrottleFor: throttleFor,
    });

    await client.get(WHO_IS_HIRING_SEARCH_URL);
    await client.get(threadItemsUrl(1));

    expect(acquired).toEqual(["hn.algolia.com", "hn.algolia.com"]);
  });

  it("refuses an error status rather than handing the body on", async () => {
    const { fetch } = recordingFetch([json({ hits: [] }, 503)]);

    await expect(
      createHnHiringClient({ fetch }).get(WHO_IS_HIRING_SEARCH_URL),
    ).rejects.toThrow(/answered 503/);
  });

  it("refuses a body that is not JSON", async () => {
    const { fetch } = recordingFetch([new Response("<html>nope</html>")]);

    await expect(
      createHnHiringClient({ fetch }).get(WHO_IS_HIRING_SEARCH_URL),
    ).rejects.toThrow(/not JSON/);
  });

  it("does not follow a redirect: a documented JSON API answering one has moved", async () => {
    const { fetch, calls } = recordingFetch([json({ hits: [] })]);

    await createHnHiringClient({ fetch }).get(WHO_IS_HIRING_SEARCH_URL);

    expect(calls[0]!.init?.redirect).toBe("manual");
  });
});
