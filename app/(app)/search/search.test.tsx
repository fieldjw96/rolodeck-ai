import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { wireText } from "../../../lib/api/wire-text";
import { findHiddenText } from "../../../lib/testing/hidden-text-scan";
import { hostileFixtureFor } from "../../../lib/testing/hostile-text-fixtures";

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
  decisionErrorMessage,
  EMPTY_FILTERS_MESSAGE,
  EMPTY_RESULTS_MESSAGE,
  LOAD_ERROR_MESSAGE,
  LOAD_MORE_ERROR_MESSAGE,
  RATE_LIMITED_DETAIL,
  ROW_DESCRIPTION_LIMIT,
  Search,
  SEARCH_FETCH_TIMEOUT_MS,
  truncatedDescription,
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

/** One row as `GET /api/search` sends it, written out rather than inferred so a fixture may
 * state `location: null` or a decision. The opened card's own fields — `website`, `founders`,
 * `links` and `sources` — are left optional, for a fixture that states none of them, the way
 * `KeptProfile` in `app/(app)/watchlist/watchlist.tsx` leaves them. */
type Row = {
  id: string;
  name: string;
  description: string;
  sector: string;
  stage: string;
  location: string | null;
  decision: "keep" | "pass" | null;
  website?: string | null;
  founders?: { name: string; role?: string; bio?: string }[] | null;
  links?: { linkedin?: string; twitter?: string; github?: string } | null;
  sources?: string[];
  hiring: { open: number; internships: number };
};

const NO_OPEN_ROLES = { open: 0, internships: 0 };

const acme: Row = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "Acme",
  description: "Acme builds warehouse robots.",
  sector: "hardware-robotics",
  stage: "seed",
  location: "San Francisco, CA",
  decision: null,
  hiring: NO_OPEN_ROLES,
};

/** Comfortably past `ROW_DESCRIPTION_LIMIT`, with a tail that can only be on screen once the
 * row has actually been expanded. */
const LONG_DESCRIPTION = `Acme builds warehouse robots that pick, pack and sort without a human in the aisle, and sells them to the logistics operators who already run the buildings. ${"The fleet learns from every shift. ".repeat(3)}Only the whole description says kumquat.`;

/** Opens one of the two dropdowns if it is not already open, clicks an option in it, and closes
 * it again — a reader picking one filter and moving on. The list staying open through a
 * selection is `lib/ui/multi-select.test.tsx`'s own assertion, not this file's. */
function pick(filter: "Sector" | "Stage", option: string | RegExp) {
  const control = screen.getByRole("combobox", { name: new RegExp(filter) });

  if (control.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(control);
  }

  fireEvent.click(screen.getByRole("option", { name: option }));
  fireEvent.keyDown(control, { key: "Escape" });
}

const sectorFilter = () => screen.getByRole("combobox", { name: /Sector/ });
const stageFilter = () => screen.getByRole("combobox", { name: /Stage/ });

const searchCalls = (fetchMock: { mock: { calls: unknown[][] } }) =>
  fetchMock.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => url.startsWith("/api/search"));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  replace.mockClear();
  currentSearchParams = new URLSearchParams();
});

describe("the Search tab's filters", () => {
  it("does not fetch anything when no Sector or Stage is picked", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);

    expect(screen.getByText(EMPTY_FILTERS_MESSAGE)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches GET /api/search with the Sector picked, and lists what comes back", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [acme], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/search?sector=hardware-robotics"),
      expect.anything(),
    );
  });

  it("ORs several Sectors and ANDs the Stages, in the request and in the URL", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [acme], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);
    pick("Sector", "Fintech");
    pick("Sector", "Security");
    pick("Stage", "Seed");
    pick("Stage", "Series A");

    await screen.findByText("Acme");

    const last = searchCalls(fetchMock).at(-1) ?? "";
    expect(last).toContain("sector=fintech");
    expect(last).toContain("sector=security");
    expect(last).toContain("stage=seed");
    expect(last).toContain("stage=series-a");

    expect(currentSearchParams.getAll("sector")).toEqual([
      "fintech",
      "security",
    ]);
    expect(currentSearchParams.getAll("stage")).toEqual(["seed", "series-a"]);
  });

  it("unselects a Sector again, and stops querying once both filters are empty", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [acme], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);
    pick("Sector", "Fintech");
    await screen.findByText("Acme");

    const before = searchCalls(fetchMock).length;
    pick("Sector", "Fintech");

    expect(await screen.findByText(EMPTY_FILTERS_MESSAGE)).toBeInTheDocument();
    expect(searchCalls(fetchMock)).toHaveLength(before);
    expect(currentSearchParams.getAll("sector")).toEqual([]);
  });

  it("picks a Sector with the keyboard alone", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [acme], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);

    // Open, arrow to the second option, select it, close again: no pointer anywhere.
    fireEvent.keyDown(sectorFilter(), { key: "Enter" });
    fireEvent.keyDown(sectorFilter(), { key: "ArrowDown" });
    fireEvent.keyDown(sectorFilter(), { key: " " });
    fireEvent.keyDown(sectorFilter(), { key: "Escape" });

    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(currentSearchParams.getAll("sector")).toEqual(["developer-tools"]);
  });

  it("unselects a Stage with the keyboard alone", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [acme], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);
    pick("Stage", "Seed");
    await screen.findByText("Acme");

    // Reopening lands on the option already selected, so one Enter takes it back off without
    // arrowing anywhere.
    fireEvent.keyDown(stageFilter(), { key: "ArrowDown" });
    fireEvent.keyDown(stageFilter(), { key: "Enter" });

    expect(await screen.findByText(EMPTY_FILTERS_MESSAGE)).toBeInTheDocument();
    expect(currentSearchParams.getAll("stage")).toEqual([]);
  });

  it("reads the filters already in the URL on mount, fetches once, and shows them picked", async () => {
    currentSearchParams = new URLSearchParams("sector=fintech&stage=seed");
    const fetchMock = vi.fn(async () =>
      jsonResponse({ profiles: [], next_cursor: null }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);

    await screen.findByText(EMPTY_RESULTS_MESSAGE);
    expect(searchCalls(fetchMock)).toHaveLength(1);
    expect(sectorFilter()).toHaveAccessibleName("Sector Fintech");
    expect(stageFilter()).toHaveAccessibleName("Stage Seed");

    fireEvent.click(sectorFilter());
    expect(screen.getByRole("option", { name: "Fintech" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("offers Not stated as a Stage, the same label the rest of the app uses", () => {
    vi.stubGlobal("fetch", vi.fn());

    render(<Search />);
    fireEvent.click(stageFilter());

    expect(
      screen.getByRole("option", { name: "Not stated" }),
    ).toBeInTheDocument();
  });

  it("drops a slug the URL names that is not a known Sector or Stage", () => {
    currentSearchParams = new URLSearchParams("sector=not-a-real-sector");
    vi.stubGlobal("fetch", vi.fn());

    render(<Search />);

    expect(screen.getByText(EMPTY_FILTERS_MESSAGE)).toBeInTheDocument();
    expect(sectorFilter()).toHaveAccessibleName("Sector Any Sector");
  });
});

describe("the Search tab's states", () => {
  it("shows an explicit empty state when nothing matches, rather than a blank screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ profiles: [], next_cursor: null })),
    );

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    expect(await screen.findByText(EMPTY_RESULTS_MESSAGE)).toBeInTheDocument();
  });

  it("shows an explicit error when the fetch fails, rather than staying on loading forever", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response),
    );

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      LOAD_ERROR_MESSAGE,
    );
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
    pick("Sector", /Hardware & robotics/);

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
    pick("Sector", /Hardware & robotics/);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      RATE_LIMITED_DETAIL,
    );
  });

  it("loads another page onto the end of the list", async () => {
    const second = {
      ...acme,
      id: "22222222-2222-2222-2222-222222222222",
      name: "Beta Robotics",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ profiles: [acme], next_cursor: "cursor-1" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ profiles: [second], next_cursor: null }),
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    await screen.findByText("Acme");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));

    expect(await screen.findByText("Beta Robotics")).toBeInTheDocument();
    expect(screen.getByText("Acme")).toBeInTheDocument();
    expect(searchCalls(fetchMock).at(-1)).toContain("cursor=cursor-1");
    // The last page has no cursor, so there is nothing left to load.
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });
});

describe("a Search result row", () => {
  async function renderRow(overrides: Partial<Row> = {}): Promise<void> {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          profiles: [{ ...acme, ...overrides }],
          next_cursor: null,
        }),
      ),
    );

    render(<Search />);
    pick("Sector", /Hardware & robotics/);
    await screen.findByText(overrides.name ?? acme.name);
  }

  it("is one full-width row per company, naming its Sector, Stage, location and description", async () => {
    await renderRow();

    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(1);

    const row = within(rows[0]!);
    expect(row.getByRole("heading", { name: "Acme" })).toBeInTheDocument();
    expect(row.getByText("Hardware & robotics")).toBeInTheDocument();
    expect(row.getByText("Seed")).toBeInTheDocument();
    expect(row.getByText("San Francisco, CA")).toBeInTheDocument();
    expect(row.getByText("Acme builds warehouse robots.")).toBeInTheDocument();
  });

  it("leaves the Location field off a company whose Source stated none", async () => {
    await renderRow({ location: null });

    expect(screen.queryByText("Location")).toBeNull();
  });

  it("names a Kept or Passed company's decision", async () => {
    await renderRow({ decision: "keep" });

    expect(screen.getByText("Kept")).toBeInTheDocument();
  });

  it("names a Passed company's decision", async () => {
    await renderRow({ decision: "pass" });

    expect(screen.getByText("Passed")).toBeInTheDocument();
  });

  it("shows a short description in full, with nothing to expand", async () => {
    await renderRow();

    expect(screen.getByText(acme.description)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Show the whole description/ }),
    ).toBeNull();
  });

  it("renders a description carrying markup-looking text as literal words, never as markup", async () => {
    const withMarkup = '<img src=x onerror="alert(1)">Still just words.';
    await renderRow({ description: withMarkup });

    const row = within(screen.getAllByRole("listitem")[0]!);
    expect(row.getByText(withMarkup)).toBeInTheDocument();
    // A real <img> parsed from this string would be an element, not text.
    expect(document.querySelector("img")).toBeNull();
  });

  it("truncates a long description with an ellipsis, and expands and collapses it in place", async () => {
    await renderRow({ description: LONG_DESCRIPTION });

    const truncated = screen.getByText(/^Acme builds warehouse robots/);
    expect(truncated).toHaveTextContent("…");
    expect(screen.queryByText(/kumquat/)).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Show the whole description of Acme",
      }),
    );

    expect(screen.getByText(/kumquat/)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Shorten the description of Acme" }),
    );

    expect(screen.queryByText(/kumquat/)).toBeNull();
  });

  it("expands without opening the company, so the expand control is not a row click", async () => {
    await renderRow({ description: LONG_DESCRIPTION });

    fireEvent.click(
      screen.getByRole("button", {
        name: "Show the whole description of Acme",
      }),
    );

    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("opening a Search result", () => {
  /** One row, with `POST /api/profiles/:id/keep` and `/pass` answered by `decision`. */
  function stubSearchAndDecisions(
    decision: () => Response | Promise<Response>,
    profile: Row = acme,
  ) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      return url.startsWith("/api/search")
        ? jsonResponse({ profiles: [profile], next_cursor: null })
        : await decision();
    });

    vi.stubGlobal("fetch", fetchMock);

    return fetchMock;
  }

  const ok = () => ({ ok: true, status: 200 }) as Response;

  async function openAcme(): Promise<HTMLElement> {
    render(<Search />);
    pick("Sector", /Hardware & robotics/);
    fireEvent.click(await screen.findByRole("button", { name: "Open Acme" }));

    return screen.getByRole("dialog", { name: "Acme" });
  }

  it("opens the company's own profile detail, with its description", async () => {
    stubSearchAndDecisions(ok);

    const dialog = await openAcme();

    expect(
      within(dialog).getByRole("heading", { name: "Acme" }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("Acme builds warehouse robots."),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("tab", { name: "Company" })).toBeTruthy();
  });

  it("Keeps the company through the existing swipe route, and the row says Kept", async () => {
    const fetchMock = stubSearchAndDecisions(ok);

    const dialog = await openAcme();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));

    expect(await screen.findByText("Kept")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/profiles/${acme.id}/keep`,
      expect.objectContaining({ method: "POST" }),
    );
    // The decision closes the Dialog; the row stays, now badged.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Open Acme" })).toBeTruthy();
  });

  it("Passes the company through the existing swipe route, and the row says Passed", async () => {
    const fetchMock = stubSearchAndDecisions(ok);

    const dialog = await openAcme();
    fireEvent.click(within(dialog).getByRole("button", { name: "Pass" }));

    expect(await screen.findByText("Passed")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/profiles/${acme.id}/pass`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("replaces a decision already on record rather than leaving the old badge", async () => {
    stubSearchAndDecisions(ok, { ...acme, decision: "pass" });

    render(<Search />);
    pick("Sector", /Hardware & robotics/);
    await screen.findByText("Passed");

    fireEvent.click(screen.getByRole("button", { name: "Open Acme" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Acme" })).getByRole("button", {
        name: "Keep",
      }),
    );

    expect(await screen.findByText("Kept")).toBeInTheDocument();
    expect(screen.queryByText("Passed")).toBeNull();
  });

  it("says so and offers a retry when a decision fails, rather than badging it anyway", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let attempts = 0;
    stubSearchAndDecisions(() => {
      attempts += 1;
      return attempts === 1
        ? ({ ok: false, status: 500 } as Response)
        : ({ ok: true, status: 200 } as Response);
    });

    const dialog = await openAcme();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      decisionErrorMessage("Acme", "keep"),
    );
    expect(screen.queryByText("Kept")).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Kept")).toBeInTheDocument();
  });

  it("closes on Escape, leaving the row unjudged", async () => {
    stubSearchAndDecisions(ok);

    const dialog = await openAcme();
    fireEvent.keyDown(dialog, { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Kept")).toBeNull();
    expect(screen.queryByText("Passed")).toBeNull();
  });

  it("closes when the filters change, rather than hanging over results it is not part of", async () => {
    stubSearchAndDecisions(ok);

    await openAcme();
    pick("Stage", "Seed");

    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("opening a Search result with the Catalogue's extra fields", () => {
  const detailed: Row = {
    ...acme,
    website: "https://acme.example",
    founders: [{ name: "Wile Coyote", role: "CEO" }],
    links: null,
    sources: ["ycombinator", "show-hn"],
    hiring: { open: 2, internships: 0 },
  };

  async function openRow(profile: Row): Promise<HTMLElement> {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ profiles: [profile], next_cursor: null }),
      ),
    );

    render(<Search />);
    pick("Sector", /Hardware & robotics/);
    fireEvent.click(await screen.findByRole("button", { name: "Open Acme" }));

    return screen.getByRole("dialog", { name: "Acme" });
  }

  it("shows the Contact tab's link, a Team tab, Listed by and the Hiring badge, as the Watchlist's own card does", async () => {
    const dialog = await openRow(detailed);

    expect(
      within(dialog).getByRole("tab", { name: "Team" }),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/Hiring/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("tab", { name: "Company" }));
    expect(
      within(dialog).getByText("Listed by: Show HN, Y Combinator"),
    ).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("tab", { name: "Contact" }));
    expect(
      within(dialog).getByRole("link", { name: "Website" }),
    ).toHaveAttribute("href", "https://acme.example");
    expect(
      within(dialog).queryByText("No company links stated."),
    ).toBeNull();
  });

  it("shows no Team tab, no Listed by and no Hiring badge, and 'No company links stated.' for a result stating none of them", async () => {
    const dialog = await openRow(acme);

    expect(within(dialog).queryByRole("tab", { name: "Team" })).toBeNull();
    expect(within(dialog).queryByText(/Hiring/)).toBeNull();
    expect(within(dialog).queryByText(/Listed by/)).toBeNull();

    fireEvent.click(within(dialog).getByRole("tab", { name: "Contact" }));
    expect(
      within(dialog).getByText("No company links stated."),
    ).toBeInTheDocument();
  });
});

describe("truncating a row's description", () => {
  it("leaves one that fits alone, so a short description has nothing to expand", () => {
    expect(truncatedDescription("Acme builds robots.")).toBeNull();
    expect(truncatedDescription("x".repeat(ROW_DESCRIPTION_LIMIT))).toBeNull();
  });

  it("cuts at a word boundary and ends in an ellipsis", () => {
    const truncated = truncatedDescription(`${"word ".repeat(80)}tail`);

    expect(truncated).not.toBeNull();
    expect(truncated!.endsWith("…")).toBe(true);
    expect(truncated!).toMatch(/word…$/);
    expect(truncated!.length).toBeLessThanOrEqual(ROW_DESCRIPTION_LIMIT + 1);
  });

  it("cuts a single unbroken word rather than showing the whole of it", () => {
    const truncated = truncatedDescription(
      "x".repeat(ROW_DESCRIPTION_LIMIT * 2),
    );

    expect(truncated).toBe(`${"x".repeat(ROW_DESCRIPTION_LIMIT)}…`);
  });
});

/**
 * The "never settles" half of what `deck.test.tsx`'s "a page of the Deck that never arrives"
 * covers for the Deck, for both of Search's own fetches (first page and "Load more"). The
 * "refused twice" half is already covered above, by the two `RATE_LIMITED_DETAIL` tests.
 * Search's own `fetchWithTimeout` is the same `AbortController` guard, held to
 * `SEARCH_FETCH_TIMEOUT_MS` rather than the Deck's ten seconds.
 */
describe("a page of Search that never arrives", () => {
  /** A request that never answers but does honour its `AbortSignal`, as the browser's does: the
   * request Search gives up on rejects the way an aborted fetch rejects. A stub that ignored the
   * signal would hang past the timeout and prove nothing about it. */
  const neverAnswers = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"));
      });
    });

  function stubNeverAnswers(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      neverAnswers(init),
    );

    vi.stubGlobal("fetch", fetchMock);

    return fetchMock;
  }

  /** Lets every promise already resolved settle, with the clock held still — the same helper
   * `deck.test.tsx` uses so that an assertion right after doesn't race fake timers via
   * `findBy*`'s own polling. */
  const settle = () => act(async () => {});

  it("abandons a first page that never settles and shows the load error", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubNeverAnswers();

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_FETCH_TIMEOUT_MS);
    });

    expect(screen.getByRole("alert")).toHaveTextContent(LOAD_ERROR_MESSAGE);

    vi.useRealTimers();
  });

  it("abandons a load-more page that never settles and shows the load-more error", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});

    // The first page arrives with a next page behind it, so "Load more" is the fetch that is
    // then left to never answer.
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ profiles: [acme], next_cursor: "cursor-1" }),
      )
      .mockImplementation((_input: RequestInfo | URL, init?: RequestInit) =>
        neverAnswers(init),
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    await settle();
    expect(screen.getByText("Acme")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Load more" }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SEARCH_FETCH_TIMEOUT_MS);
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      LOAD_MORE_ERROR_MESSAGE,
    );

    vi.useRealTimers();
  });
});

/**
 * Ticket #481: the box browser's safety tool flagged "hidden instructions for AI agents" on the
 * Search page, with nothing visible to a human and no obvious DOM node — reached through
 * `name`, the `aria-label` of the More/Less button, the visually hidden `Open {name}` span, the
 * open Dialog's own `label`/`aria-label`, and (once the Roles tab is fetched) a posting's
 * `title`. This renders the whole payload the real `GET /api/search` and
 * `GET /api/profiles/:id/roles` would send — each hostile fixture run through `wireText`, the
 * same guard those routes' own `toJson` runs, so the stub is what the wire boundary would
 * actually answer with — and scans `document.body.innerHTML`, which is what
 * `screen.getByText` alone would miss: every attribute, the clipped `Open {name}` label, and
 * the Roles tab's own markup once it has loaded.
 */
describe("Search against hostile fixtures", () => {
  const hostileName = hostileFixtureFor("Acme");
  const hostileDescription = hostileFixtureFor("Acme builds warehouse robots.");
  const hostileLocation = hostileFixtureFor("San Francisco, CA");
  const hostileRoleTitle = hostileFixtureFor("Senior Robotics Engineer");

  /** What `GET /api/search` and `GET /api/profiles/:id/roles` actually send: each fixture run
   * through the same `wireText` their real `toJson` runs it through. */
  const hostileRow: Row = {
    ...acme,
    name: wireText(hostileName),
    description: wireText(hostileDescription),
    location: wireText(hostileLocation),
  };

  function stubHostileSearchAndRoles(): void {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.startsWith("/api/search")) {
        return jsonResponse({ profiles: [hostileRow], next_cursor: null });
      }

      if (url.includes("/roles")) {
        return jsonResponse({
          roles: [
            {
              title: wireText(hostileRoleTitle),
              location: null,
              employment_type: "full-time",
              is_internship: false,
              url: "https://acme.example/careers/1",
              posted_at: null,
            },
          ],
          has_board: true,
        });
      }

      return { ok: true, status: 200 } as Response;
    });

    vi.stubGlobal("fetch", fetchMock);
  }

  it("carries no hidden text into the row, and still shows the visible pitch and name", async () => {
    stubHostileSearchAndRoles();

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    await screen.findByText("Acme");

    expect(findHiddenText(document.body.innerHTML)).toEqual([]);
    expect(
      screen.getByText("Acme builds warehouse robots."),
    ).toBeInTheDocument();
    expect(screen.getByText("San Francisco, CA")).toBeInTheDocument();
  });

  it("carries no hidden text into the open Dialog or its Roles tab, and still shows the role title", async () => {
    stubHostileSearchAndRoles();

    render(<Search />);
    pick("Sector", /Hardware & robotics/);

    await screen.findByText("Acme");
    fireEvent.click(screen.getByRole("button", { name: "Open Acme" }));

    const dialog = screen.getByRole("dialog", { name: "Acme" });
    fireEvent.click(within(dialog).getByRole("tab", { name: /Roles/ }));

    await waitFor(() => {
      expect(
        within(dialog).getByText("Senior Robotics Engineer"),
      ).toBeInTheDocument();
    });

    expect(findHiddenText(document.body.innerHTML)).toEqual([]);
  });
});
