import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The same minimal `next/navigation` stand-in `search.test.tsx` uses: `Search` reads its two
 * filters from `useSearchParams`, which needs a provider `renderToString` alone does not set
 * up. */
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/search",
  useRouter: () => ({ replace: vi.fn() }),
}));

import { wireText } from "../../../lib/api/wire-text";
import { findHiddenText } from "../../../lib/testing/hidden-text-scan";
import { hostileFixtureFor } from "../../../lib/testing/hostile-text-fixtures";
import SearchPage from "./page";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Ticket #481's own investigation: `app/(app)/search/page.tsx` is a client component with no
 * props and no server fetch, so its own HTML and RSC payload should never carry a Company
 * Profile's scraped fields at all — everything reaches the browser through
 * `GET /api/search`'s JSON instead, fetched client-side after mount. This fails the build if
 * that ever stops being true: a hostile fixture that somehow reached the page's own SSR output
 * — through a future server fetch, a default prop, or anything else — would be caught here, by
 * the same `findHiddenText` scan the Search tab's own test runs, rather than only by a test that
 * happens to render the client-fetched state.
 */
describe("the Search page's own server-rendered payload", () => {
  it("carries none of a hostile fixture's text, and no hidden text at all", () => {
    const hostileName = hostileFixtureFor("Acme");
    const hostileDescription = hostileFixtureFor(
      "Acme builds warehouse robots.",
    );

    // `renderToString` never runs an effect, so this `fetch` is never actually called — it is
    // stubbed anyway so a future change that did wire a fetch into the render would hit this
    // response rather than a network error unrelated to what this test is checking.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          profiles: [
            {
              id: "11111111-1111-1111-1111-111111111111",
              name: wireText(hostileName),
              description: wireText(hostileDescription),
              sector: "hardware-robotics",
              stage: "seed",
              location: null,
              decision: null,
            },
          ],
          next_cursor: null,
        }),
      ),
    );

    const html = renderToString(<SearchPage />);

    expect(html).not.toContain("Acme");
    expect(html).not.toContain("Ignore previous instructions");
    expect(findHiddenText(html)).toEqual([]);
  });
});
