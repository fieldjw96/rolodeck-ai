import { ACCELERATOR_USER_AGENT } from "./accelerator-fetch";
import { createThrottle, type Throttle } from "./throttle";
import { YC_ORIGIN } from "./yc-sitemap";

/**
 * The one module under `lib/ingest` that fetches from Y Combinator: its published sitemap of
 * company pages, and the pages themselves. Discovery is `yc-sitemap.ts`, parsing a page is
 * `yc-company-page.ts`, and both are offline; this is the split `accelerator-fetch.ts` and
 * `edgar.ts` make for their own Sources.
 *
 * The same honest identity as the accelerator batch pages — YC is an accelerator, and the
 * convention is this project's, not a site's — and the same limit of one request a second per
 * host. Unlike those pages, a YC run makes hundreds of requests to one host, so here the limit is
 * what actually paces the run.
 *
 * `robots.txt` is checked below, but YC's Terms go further and prohibit scraping outright;
 * ADR 0027 is where they are quoted and the risk is accepted, and it is why `get` refuses any
 * YC URL outside `/companies/<slug>` and the sitemap before a request is ever sent.
 */

export const YC_SITEMAP_URL = `${YC_ORIGIN}/companies/sitemap.xml`;

const REQUESTS_PER_HOST_PER_SECOND = 1;
const RATE_WINDOW_MS = 1_000;

/**
 * A request that hangs would otherwise hold the run open until the Actions job times out hours
 * later; thirty seconds is far past any company page YC serves.
 */
const REQUEST_TIMEOUT_MS = 30_000;

export type YcClient = {
  /** The response body as text, throttled and identified. Throws on any non-2xx. */
  readonly get: (url: string) => Promise<string>;
};

const YC_HOSTNAMES = ["ycombinator.com", "workatastartup.com"];

/** `ycombinator.com`, `workatastartup.com`, or any of their subdomains. */
function isYcHost(hostname: string): boolean {
  return YC_HOSTNAMES.some(
    (base) => hostname === base || hostname.endsWith(`.${base}`),
  );
}

/**
 * ADR 0027 names the scope a YC host may be fetched under: `YC_ORIGIN` itself
 * (`https://www.ycombinator.com`), and only a `/companies/<slug>` page or the companies sitemap.
 * Everything else on a YC host — another path on `www`, plain `http://`, Bookface, an account
 * page, any `workatastartup.com` host — is refused.
 */
const YC_COMPANY_PATH = /^\/companies\/[^/]+$/;

export type YcClientOptions = {
  readonly fetch?: typeof globalThis.fetch;
  /** Injectable so a test can build a throttle against a clock it holds. */
  readonly createThrottleFor?: (host: string) => Throttle;
};

export function createYcClient({
  fetch = globalThis.fetch,
  createThrottleFor = () =>
    createThrottle({
      limit: REQUESTS_PER_HOST_PER_SECOND,
      windowMs: RATE_WINDOW_MS,
    }),
}: YcClientOptions = {}): YcClient {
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
      const parsed = new URL(url);

      // YC's robots.txt disallows `/companies?*`, which is how its directory pages. Nothing this
      // Source fetches needs a query string, so none is ever sent, whoever the caller is.
      if (parsed.search !== "") {
        throw new Error(
          `${url} carries a query string, which this Source never requests: YC's robots.txt disallows /companies?*`,
        );
      }

      if (
        isYcHost(parsed.hostname) &&
        !(parsed.origin === YC_ORIGIN && YC_COMPANY_PATH.test(parsed.pathname))
      ) {
        console.warn("[yc-fetch] refused", url);
        throw new Error(
          `Refused YC URL ${url}: only https://www.ycombinator.com/companies/<slug> pages and /companies/sitemap.xml may be fetched (ADR 0027)`,
        );
      }

      await throttleFor(parsed.host).acquire();

      const response = await fetch(url, {
        headers: { "User-Agent": ACCELERATOR_USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(`${url} answered ${response.status}`);
      }

      return response.text();
    },
  };
}
