import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/** A real (if minimal) `URLSearchParams`, the same approach `watchlist.test.tsx` takes: `Search`'s
 * own `.getAll()` and `.toString()` calls behave exactly as they do against the real thing. */
let currentSearchParams = new URLSearchParams();
const replace = vi.fn((url: string) => {
  const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
  currentSearchParams = new URLSearchParams(query);
});

vi.mock("next/navigation", () => ({
  useSearchParams: () => currentSearchParams,
  usePathname: () => "/search",
  useRouter: () => ({ replace }),
}));

import {
  EMPTY_FILTERS_MESSAGE,
  EMPTY_RESULTS_MESSAGE,
  LOAD_ERROR_MESSAGE,
  RATE_LIMITED_DETAIL,
  Search,
} from "./search";

function jsonResponse(
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    json: async () => body,
  } as Response;
}

const acme = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "Acme",
  sector: "hardware-robotics",
  stage: "seed",
  location: "San Francisco, CA",
  decision: null as "keep" | "pass" | null,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  currentSearchParams = new URLSearchParams();
});

describe("the Search tab", () => {
  it("does not fetch anything when no Sector or Stage is picked", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);

    expect(screen.getByText(EMPTY_FILTERS_MESSAGE)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches GET /api/search with the Sector checked, and lists what comes back", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [acme], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);

    fireEvent.click(
      screen.getByRole("checkbox", { name: /Hardware & robotics/ }),
    );

    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/search?sector=hardware-robotics"),
      expect.anything(),
    );
  });

  it("shows an explicit empty state when nothing matches, rather than a blank screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ profiles: [], next_cursor: null })),
    );

    render(<Search />);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Hardware & robotics/ }),
    );

    expect(await screen.findByText(EMPTY_RESULTS_MESSAGE)).toBeInTheDocument();
  });

  it("shows an explicit error when the fetch fails, rather than staying on loading forever", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response),
    );

    render(<Search />);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Hardware & robotics/ }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      LOAD_ERROR_MESSAGE,
    );
  });

  it("names a Kept or Passed company's decision", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          profiles: [{ ...acme, decision: "keep" }],
          next_cursor: null,
        }),
      ),
    );

    render(<Search />);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Hardware & robotics/ }),
    );

    expect(await screen.findByText("Kept")).toBeInTheDocument();
  });

  it("reads the filters already in the URL on mount, and fetches once for them", async () => {
    currentSearchParams = new URLSearchParams("sector=fintech&stage=seed");
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);

    await screen.findByText(EMPTY_RESULTS_MESSAGE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("checkbox", { name: "Fintech" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Seed" })).toBeChecked();
  });

  it("drops a slug the URL names that is not a known Sector or Stage", () => {
    currentSearchParams = new URLSearchParams("sector=not-a-real-sector");
    vi.stubGlobal("fetch", vi.fn());

    render(<Search />);

    expect(screen.getByText(EMPTY_FILTERS_MESSAGE)).toBeInTheDocument();
  });

  it("honours Retry-After on a 429 rather than leaving the reader on loading forever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        return call === 1
          ? ({
              ok: false,
              status: 429,
              headers: new Headers({ "Retry-After": "1" }),
            } as Response)
          : jsonResponse({ profiles: [acme], next_cursor: null });
      }),
    );

    render(<Search />);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Hardware & robotics/ }),
    );

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await screen.findByText("Acme")).toBeInTheDocument();

    vi.useRealTimers();
  });

  it("gives up with wait-and-retry copy on a second 429", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          ({ ok: false, status: 429, headers: new Headers() }) as Response,
      ),
    );

    render(<Search />);
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Hardware & robotics/ }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      RATE_LIMITED_DETAIL,
    );
  });
});
