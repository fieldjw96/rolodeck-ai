import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  Diary,
  EMPTY_DIARY_MESSAGE,
  EMPTY_DIARY_WITH_PAST_MESSAGE,
  HIDE_PAST_LABEL,
  KEPT_ATTENDING_LABEL,
  LOAD_ERROR_MESSAGE,
  LOADING_DIARY_MESSAGE,
  LOOSE_EVENTS_HEADING,
  NO_MATCHING_EVENTS_MESSAGE,
  NO_WATCHLIST_MESSAGE,
  OTHER_EVENTS_HEADING,
  PAST_EVENTS_HEADING,
  SHOW_PAST_LABEL,
  UPCOMING_EVENTS_HEADING,
  type DiaryEntry,
} from "./diary";

const SUMMIT: DiaryEntry = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "Sprocket Summit",
  start_date: "2026-10-01",
  start_time: null,
  end_date: "2026-10-02",
  location: "San Francisco",
  url: "https://example.com/summit",
  important: true,
  kept_companies: ["Quiet Co", "Sprocket"],
  relevance: "confirmed",
  matched_companies: [
    { name: "Quiet Co", evidence: "attendance" },
    { name: "Sprocket", evidence: "attendance" },
  ],
  past: false,
};

const DEMO_DAY: DiaryEntry = {
  id: "22222222-2222-2222-2222-222222222222",
  name: "Demo Day",
  start_date: "2026-11-01",
  start_time: null,
  end_date: null,
  location: null,
  url: "https://example.com/demo-day",
  important: false,
  kept_companies: [],
  relevance: "possible",
  matched_companies: [{ name: "Acme", evidence: "title" }],
  past: false,
};

const LOOSE_EVENT: DiaryEntry = {
  id: "44444444-4444-4444-4444-444444444444",
  name: "Robotics Mixer",
  start_date: "2026-11-02",
  start_time: null,
  end_date: null,
  location: null,
  url: "https://example.com/robotics-mixer",
  important: false,
  kept_companies: [],
  relevance: "loose",
  matched_companies: [{ name: "Gearworks", evidence: "sector" }],
  past: false,
};

const NONE_EVENT: DiaryEntry = {
  id: "55555555-5555-5555-5555-555555555555",
  name: "Unrelated Happy Hour",
  start_date: "2026-11-03",
  start_time: null,
  end_date: null,
  location: null,
  url: "https://example.com/happy-hour",
  important: false,
  kept_companies: [],
  relevance: "none",
  matched_companies: [],
  past: false,
};

// Past and confirmed, so the headings test below still finds it without pressing the reveal
// control: that control's own behaviour has tests of its own further down.
const OLD_MIXER: DiaryEntry = {
  id: "33333333-3333-3333-3333-333333333333",
  name: "Old Founders Mixer",
  start_date: "2026-01-01",
  start_time: null,
  end_date: null,
  location: null,
  url: "https://example.com/old-mixer",
  important: true,
  kept_companies: ["Old Co"],
  relevance: "confirmed",
  matched_companies: [{ name: "Old Co", evidence: "attendance" }],
  past: true,
};

function jsonResponse(body: unknown): Response {
  return { ok: true, json: async () => body } as Response;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Diary's default view", () => {
  it("lists every confirmed or possible Event from GET /api/events, in the order it arrives", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ events: [SUMMIT, DEMO_DAY] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    const headings = await screen.findAllByRole("heading", { level: 2 });

    expect(headings.map((heading) => heading.textContent)).toEqual([
      "Sprocket Summit",
      "Demo Day",
    ]);
    expect(fetchMock).toHaveBeenCalledWith("/api/events");
    expect(screen.getByText("2 Events")).toBeInTheDocument();
  });

  it("shows each Event's dates, location and link", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [SUMMIT, DEMO_DAY] })),
    );

    render(<Diary />);

    const link = await screen.findByRole("link", { name: "Sprocket Summit" });

    expect(link).toHaveAttribute("href", "https://example.com/summit");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(
      screen.getByText("Thu, Oct 1, 2026", { selector: "time" }),
    ).toHaveAttribute("datetime", "2026-10-01");
    expect(
      screen.getByText("Fri, Oct 2, 2026", { selector: "time" }),
    ).toBeInTheDocument();
    expect(screen.getByText("San Francisco")).toBeInTheDocument();
    // A one-day Event shows one date, not a range.
    expect(screen.getByText("Sun, Nov 1, 2026").closest("p")).toHaveTextContent(
      /^Sun, Nov 1, 2026$/,
    );
  });

  it("shows a designed empty state when there are no upcoming Events", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [] })),
    );

    render(<Diary />);

    expect(await screen.findByText(EMPTY_DIARY_MESSAGE)).toBeInTheDocument();
  });

  it("asks for past Events too when the toggle is pressed", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ events: [] }));
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);
    await screen.findByText(EMPTY_DIARY_MESSAGE);

    const toggle = screen.getByRole("button", { name: SHOW_PAST_LABEL });
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(toggle);

    expect(
      await screen.findByText(EMPTY_DIARY_WITH_PAST_MESSAGE),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/events?include=past");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
  });

  it("groups Events under 'Past' and 'Upcoming' headings once past Events are shown, and renders no headings otherwise", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      jsonResponse({
        events: url.includes("include=past")
          ? [OLD_MIXER, SUMMIT, DEMO_DAY]
          : [SUMMIT, DEMO_DAY],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    await screen.findByRole("heading", { level: 2, name: "Demo Day" });
    expect(screen.queryByText(PAST_EVENTS_HEADING)).toBeNull();
    expect(screen.queryByText(UPCOMING_EVENTS_HEADING)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: SHOW_PAST_LABEL }));

    // Wait for the past event to appear
    await screen.findByRole("heading", {
      level: 2,
      name: "Old Founders Mixer",
    });

    const headings = screen.getAllByRole("heading", { level: 2 });
    expect(headings.map((heading) => heading.textContent)).toEqual([
      PAST_EVENTS_HEADING,
      "Old Founders Mixer",
      UPCOMING_EVENTS_HEADING,
      "Sprocket Summit",
      "Demo Day",
    ]);
  });

  it("shows an explicit error when the fetch fails, rather than staying on loading forever", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response),
    );

    render(<Diary />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      LOAD_ERROR_MESSAGE,
    );
  });

  it("renders an Event's name and location carrying markup-looking text as literal words, never as markup", async () => {
    const withMarkup = '<img src=x onerror="alert(1)">Still just words.';
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          events: [{ ...DEMO_DAY, name: withMarkup, location: withMarkup }],
        }),
      ),
    );

    render(<Diary />);

    expect(await screen.findAllByText(withMarkup)).toHaveLength(2);
    // A real <img> parsed from this string would be an element, not text.
    expect(document.querySelector("img")).toBeNull();
  });
});

describe("the loosely linked and other Events reveal control", () => {
  it("hides the loose and none tiers by default, reveals them grouped under their own headings on a click, and re-collapses on the next", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          events: [SUMMIT, DEMO_DAY, LOOSE_EVENT, NONE_EVENT],
        }),
      ),
    );

    render(<Diary />);

    await screen.findByRole("heading", { level: 2, name: "Sprocket Summit" });
    expect(
      screen.queryByRole("heading", { level: 2, name: "Robotics Mixer" }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { level: 2, name: "Unrelated Happy Hour" }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { level: 2, name: LOOSE_EVENTS_HEADING }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { level: 2, name: OTHER_EVENTS_HEADING }),
    ).toBeNull();

    const reveal = screen.getByRole("button", {
      name: "Show 2 loosely linked and other Events",
    });
    expect(reveal).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(reveal);

    expect(reveal).toHaveAttribute("aria-expanded", "true");
    expect(
      await screen.findByRole("heading", { level: 2, name: "Robotics Mixer" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Unrelated Happy Hour" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: LOOSE_EVENTS_HEADING }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: OTHER_EVENTS_HEADING }),
    ).toBeInTheDocument();

    fireEvent.click(reveal);

    expect(reveal).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("heading", { level: 2, name: "Robotics Mixer" }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { level: 2, name: LOOSE_EVENTS_HEADING }),
    ).toBeNull();
  });

  it("reads 'Hide' instead of 'Show' while expanded", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ events: [SUMMIT, DEMO_DAY, LOOSE_EVENT, NONE_EVENT] }),
      ),
    );

    render(<Diary />);

    const reveal = await screen.findByRole("button", {
      name: "Show 2 loosely linked and other Events",
    });

    fireEvent.click(reveal);

    expect(reveal).toHaveAttribute("aria-expanded", "true");
    expect(reveal).toHaveTextContent("Hide 2 loosely linked and other Events");

    fireEvent.click(reveal);

    expect(reveal).toHaveAttribute("aria-expanded", "false");
    expect(reveal).toHaveTextContent("Show 2 loosely linked and other Events");
  });

  it("is not rendered when there is nothing to reveal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [SUMMIT, DEMO_DAY] })),
    );

    render(<Diary />);

    await screen.findByRole("heading", { level: 2, name: "Sprocket Summit" });
    expect(
      screen.queryByRole("button", { name: /loosely linked/i }),
    ).toBeNull();
  });

  it("caps a hidden tier at 5 Events per day, expanding the rest behind a '+N more' button", async () => {
    const day = "2026-12-10";
    const manyLoose: DiaryEntry[] = Array.from({ length: 6 }, (_, index) => ({
      ...LOOSE_EVENT,
      id: `77777777-7777-7777-7777-${String(index).padStart(12, "0")}`,
      name: `Loose Event ${index + 1}`,
      start_date: day,
    }));

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [SUMMIT, ...manyLoose] })),
    );

    render(<Diary />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Show 6 loosely linked and other Events",
      }),
    );

    expect(
      await screen.findAllByRole("heading", { level: 2, name: /^Loose Event/ }),
    ).toHaveLength(5);

    const moreButton = screen.getByRole("button", { name: /^\+1 more on /i });
    fireEvent.click(moreButton);

    expect(
      await screen.findAllByRole("heading", { level: 2, name: /^Loose Event/ }),
    ).toHaveLength(6);
    expect(screen.queryByRole("button", { name: /^\+1 more on /i })).toBeNull();
  });
});

describe("a card's tier label, matched companies and reason", () => {
  it("names the tier, the matched company and the reason for confirmed, possible and loose, and shows nothing for none", async () => {
    const possibleByLink: DiaryEntry = {
      ...DEMO_DAY,
      id: "66666666-6666-6666-6666-666666666666",
      name: "Beacon Night",
      matched_companies: [{ name: "Beacon", evidence: "link" }],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          events: [SUMMIT, DEMO_DAY, possibleByLink, LOOSE_EVENT, NONE_EVENT],
        }),
      ),
    );

    render(<Diary />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Show 2 loosely linked and other Events",
      }),
    );

    const summit = screen
      .getByRole("heading", { level: 2, name: "Sprocket Summit" })
      .closest("article");
    const demoDay = screen
      .getByRole("heading", { level: 2, name: "Demo Day" })
      .closest("article");
    const linkMatch = screen
      .getByRole("heading", { level: 2, name: "Beacon Night" })
      .closest("article");
    const loose = await screen
      .findByRole("heading", { level: 2, name: "Robotics Mixer" })
      .then((heading) => heading.closest("article"));
    const none = screen
      .getByRole("heading", { level: 2, name: "Unrelated Happy Hour" })
      .closest("article");

    expect(within(summit!).getByText("Attending")).toBeVisible();
    expect(within(summit!).getByText(`${KEPT_ATTENDING_LABEL}:`)).toBeVisible();
    expect(summit).toHaveTextContent("Quiet Co, Sprocket");

    expect(within(demoDay!).getByText("May attend")).toBeVisible();
    expect(
      within(demoDay!).getByText("Acme — Named in the event title"),
    ).toBeVisible();

    expect(within(linkMatch!).getByText("May attend")).toBeVisible();
    expect(
      within(linkMatch!).getByText("Beacon — Linked to the company's own site"),
    ).toBeVisible();

    expect(within(loose!).getByText("Loosely linked")).toBeVisible();
    expect(within(loose!).getByText("Gearworks — Same Sector")).toBeVisible();

    expect(within(none!).queryByText("Attending")).toBeNull();
    expect(within(none!).queryByText("May attend")).toBeNull();
    expect(within(none!).queryByText("Loosely linked")).toBeNull();
    expect(within(none!).queryByRole("list")).toBeNull();
  });
});

describe("the empty Watchlist state", () => {
  it("shows a designed empty state above the reveal control when nothing is confirmed or possible, leaving only 'Other' to reveal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [NONE_EVENT] })),
    );

    render(<Diary />);

    expect(await screen.findByText(NO_WATCHLIST_MESSAGE)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Show 1 loosely linked and other Events",
      }),
    );

    expect(
      screen.getByRole("heading", { level: 2, name: OTHER_EVENTS_HEADING }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 2, name: LOOSE_EVENTS_HEADING }),
    ).toBeNull();
  });

  it("shows the empty state with only 'Loosely linked' to reveal for a Sectors-only reader with no Keep-matched Event", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [LOOSE_EVENT] })),
    );

    render(<Diary />);

    expect(await screen.findByText(NO_WATCHLIST_MESSAGE)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Show 1 loosely linked and other Events",
      }),
    );

    expect(
      screen.getByRole("heading", { level: 2, name: LOOSE_EVENTS_HEADING }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 2, name: OTHER_EVENTS_HEADING }),
    ).toBeNull();
  });
});

describe("the empty state keyed on kept_count", () => {
  it("shows 'Keep a few companies' when kept_count is 0, even with Events present", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [NONE_EVENT], kept_count: 0 })),
    );

    render(<Diary />);

    expect(await screen.findByText(NO_WATCHLIST_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText(NO_MATCHING_EVENTS_MESSAGE)).toBeNull();
  });

  it("shows 'No matching events yet', naming the count, once kept_count is positive", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [NONE_EVENT], kept_count: 17 })),
    );

    render(<Diary />);

    expect(
      await screen.findByText(NO_MATCHING_EVENTS_MESSAGE),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "None of your 17 Kept companies match an Event yet. Loosely linked and other Events are one click below.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(NO_WATCHLIST_MESSAGE)).toBeNull();
  });

  it("reads singular for a single Kept company", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [NONE_EVENT], kept_count: 1 })),
    );

    render(<Diary />);

    expect(
      await screen.findByText(
        "None of your 1 Kept company matches an Event yet. Loosely linked and other Events are one click below.",
      ),
    ).toBeInTheDocument();
  });

  it("never shows 'No matching events yet' once a confirmed or possible Event is present", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [SUMMIT], kept_count: 17 })),
    );

    render(<Diary />);

    await screen.findByRole("heading", { level: 2, name: "Sprocket Summit" });
    expect(screen.queryByText(NO_MATCHING_EVENTS_MESSAGE)).toBeNull();
    expect(screen.queryByText(NO_WATCHLIST_MESSAGE)).toBeNull();
  });

  it("checks kept_count separately for the Past and Upcoming sections", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        events: [
          {
            ...OLD_MIXER,
            important: false,
            relevance: "none",
            matched_companies: [],
          },
          DEMO_DAY,
        ],
        kept_count: 17,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);
    await screen.findByRole("heading", { level: 2, name: "Demo Day" });

    fireEvent.click(screen.getByRole("button", { name: SHOW_PAST_LABEL }));

    // The Past section has nothing confirmed or possible, so it gets its own notice; the
    // Upcoming section has "Demo Day" (possible), so it gets none.
    expect(
      await screen.findByText(NO_MATCHING_EVENTS_MESSAGE),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "Demo Day" }),
    ).toBeInTheDocument();
  });
});

describe("a payload from before relevance existed", () => {
  it("still marks an important Event in words, with no relevance or matched_companies field at all", async () => {
    const legacyImportant: DiaryEntry = {
      id: "88888888-8888-8888-8888-888888888888",
      name: "Legacy Important Event",
      start_date: "2026-11-05",
      start_time: null,
      end_date: null,
      location: null,
      url: "https://example.com/legacy-important",
      important: true,
      kept_companies: ["Acme"],
      past: false,
    };
    delete legacyImportant.relevance;
    delete legacyImportant.matched_companies;

    const legacyOther: DiaryEntry = {
      ...legacyImportant,
      id: "99999999-9999-9999-9999-999999999999",
      name: "Legacy Other Event",
      important: false,
      kept_companies: [],
    };
    delete legacyOther.relevance;
    delete legacyOther.matched_companies;

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ events: [legacyImportant, legacyOther] }),
      ),
    );

    render(<Diary />);

    const important = await screen
      .findByRole("heading", { level: 2, name: "Legacy Important Event" })
      .then((heading) => heading.closest("article"));

    expect(within(important!).getByText("Attending")).toBeVisible();
    expect(
      within(important!).getByText(`${KEPT_ATTENDING_LABEL}:`),
    ).toBeVisible();
    expect(important).toHaveTextContent("Acme");

    expect(
      screen.queryByRole("heading", { level: 2, name: "Legacy Other Event" }),
    ).toBeNull();
  });
});

describe("an Event's start time", () => {
  const renderWith = (events: DiaryEntry[]) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events })),
    );
    render(<Diary />);
  };

  it("reads the date, then the stated time, with the local time in `datetime`", async () => {
    renderWith([
      { ...DEMO_DAY, start_date: "2026-12-04", start_time: "18:00" },
    ]);

    const start = await screen.findByText("Fri, Dec 4, 2026 · 6:00 PM", {
      selector: "time",
    });

    // The Event's own clock time, carried as a local datetime: no offset and no `Z`, because
    // the Source never told us the Event's zone.
    expect(start).toHaveAttribute("datetime", "2026-12-04T18:00");
  });

  it("reads exactly as before where the Source stated no time", async () => {
    renderWith([{ ...DEMO_DAY, start_date: "2026-12-04", start_time: null }]);

    const start = await screen.findByText("Fri, Dec 4, 2026", {
      selector: "time",
    });

    expect(start).toHaveAttribute("datetime", "2026-12-04");
    expect(start.closest("p")).toHaveTextContent(/^Fri, Dec 4, 2026$/);
  });

  it("hangs the time off the start of a multi-day Event, not off the range", async () => {
    renderWith([
      {
        ...SUMMIT,
        start_date: "2026-12-03",
        start_time: "09:00",
        end_date: "2026-12-05",
      },
    ]);

    const start = await screen.findByText("Thu, Dec 3, 2026 · 9:00 AM", {
      selector: "time",
    });

    expect(start.closest("p")).toHaveTextContent(
      /^Thu, Dec 3, 2026 · 9:00 AM – Sat, Dec 5, 2026$/,
    );
  });

  // A mocked payload written before the field existed — one of `e2e/`'s, say — states nothing
  // about a time, which is the same claim as null rather than a reason to break.
  it("renders a payload with no start_time field at all", async () => {
    const withoutTheField: DiaryEntry = { ...DEMO_DAY };
    delete withoutTheField.start_time;
    renderWith([withoutTheField]);

    expect(Object.hasOwn(withoutTheField, "start_time")).toBe(false);

    const start = await screen.findByText("Sun, Nov 1, 2026", {
      selector: "time",
    });

    expect(start).toHaveAttribute("datetime", "2026-11-01");
  });
});

describe("the past Events toggle", () => {
  it("reads 'Show past Events' while past Events are hidden and 'Hide past Events' while they are shown", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ events: [SUMMIT, DEMO_DAY] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    const toggle = await screen.findByRole("button", { name: SHOW_PAST_LABEL });
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(toggle);

    expect(toggle).toHaveTextContent(HIDE_PAST_LABEL);
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(toggle);

    expect(toggle).toHaveTextContent(SHOW_PAST_LABEL);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it("never renders LOADING_DIARY_MESSAGE after the first load, even while fetching past Events", async () => {
    let resolvePastFetch: ((value: unknown) => void) | null = null;
    const pastFetchPromise = new Promise((resolve) => {
      resolvePastFetch = resolve;
    });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("include=past")) {
        await pastFetchPromise;
      }
      return jsonResponse({
        events: url.includes("include=past")
          ? [OLD_MIXER, SUMMIT, DEMO_DAY]
          : [SUMMIT, DEMO_DAY],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    // First load completes, Upcoming events are visible.
    const summitHeading = await screen.findByRole("heading", {
      level: 2,
      name: "Sprocket Summit",
    });
    expect(summitHeading).toBeInTheDocument();

    // Click the toggle to show past Events.
    const toggle = screen.getByRole("button", { name: SHOW_PAST_LABEL });
    fireEvent.click(toggle);

    // The Upcoming section stays in the document while the past request is pending.
    // Check by role since the DOM elements might be recreated during re-render
    expect(
      screen.getByRole("heading", { level: 2, name: "Sprocket Summit" }),
    ).toBeInTheDocument();

    // LOADING_DIARY_MESSAGE never appears.
    expect(screen.queryByText(LOADING_DIARY_MESSAGE)).toBeNull();

    // Resolve the past fetch.
    resolvePastFetch!(null);

    // Now the Past section appears with the Old Mixer event.
    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Old Founders Mixer",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(LOADING_DIARY_MESSAGE)).toBeNull();
  });

  it("fetches /api/events?include=past only once, reusing the past list on hide and show", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      jsonResponse({
        events: url.includes("include=past")
          ? [OLD_MIXER, SUMMIT, DEMO_DAY]
          : [SUMMIT, DEMO_DAY],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    await screen.findByRole("heading", { level: 2, name: "Sprocket Summit" });

    // Initial fetch for upcoming only.
    expect(fetchMock).toHaveBeenCalledWith("/api/events");

    const toggle = screen.getByRole("button", { name: SHOW_PAST_LABEL });

    // Show past Events.
    fireEvent.click(toggle);
    await screen.findByRole("heading", {
      level: 2,
      name: "Old Founders Mixer",
    });
    expect(fetchMock).toHaveBeenLastCalledWith("/api/events?include=past");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Hide past Events.
    fireEvent.click(toggle);
    // Page returns to upcoming-only view, so no Past heading should exist
    expect(
      screen.queryByText(PAST_EVENTS_HEADING, { selector: "h2" }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", { level: 2, name: "Sprocket Summit" }),
    ).toBeInTheDocument();
    // No new fetch.
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Show past Events again.
    fireEvent.click(toggle);
    // Still no new fetch.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not start another fetch if the toggle is pressed while the first past fetch is in flight", async () => {
    let resolvePastFetch: ((value: unknown) => void) | null = null;
    const pastFetchPromise = new Promise((resolve) => {
      resolvePastFetch = resolve;
    });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("include=past")) {
        await pastFetchPromise;
      }
      return jsonResponse({
        events: url.includes("include=past")
          ? [OLD_MIXER, SUMMIT, DEMO_DAY]
          : [SUMMIT, DEMO_DAY],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    await screen.findByRole("heading", { level: 2, name: "Sprocket Summit" });

    const toggle = screen.getByRole("button", { name: SHOW_PAST_LABEL });

    // Click the toggle to start the past fetch.
    fireEvent.click(toggle);

    // Press it again while the fetch is in flight.
    fireEvent.click(toggle);

    // Then press it one more time to show past again.
    fireEvent.click(toggle);

    // Resolve the fetch.
    resolvePastFetch!(null);

    // Should have called fetch exactly twice: once for upcoming, once for past.
    await screen.findByRole("heading", {
      level: 2,
      name: "Old Founders Mixer",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows an inline error with a Retry button in the Past section if the past fetch fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    let resolvePastFetch: ((value: unknown) => void) | null = null;
    const pastFetchPromise = new Promise((resolve) => {
      resolvePastFetch = resolve;
    });

    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("include=past")) {
        await pastFetchPromise;
        return { ok: false, status: 500 } as Response;
      }
      return jsonResponse({ events: [SUMMIT, DEMO_DAY] });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    await screen.findByRole("heading", { level: 2, name: "Sprocket Summit" });

    const toggle = screen.getByRole("button", { name: SHOW_PAST_LABEL });
    fireEvent.click(toggle);

    // Resolve the failed fetch.
    resolvePastFetch!(null);

    // The Upcoming section stays visible.
    expect(
      await screen.findByRole("heading", { level: 2, name: "Sprocket Summit" }),
    ).toBeInTheDocument();

    // The error notice appears in the Past section with a Retry button.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      LOAD_ERROR_MESSAGE,
    );
    const retryButton = screen.getByRole("button", { name: "Retry" });
    expect(retryButton).toBeInTheDocument();

    // Clicking Retry refetches the past Events.
    let resolveRetryFetch: ((value: unknown) => void) | null = null;
    const retryFetchPromise = new Promise((resolve) => {
      resolveRetryFetch = resolve;
    });

    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("include=past")) {
        await retryFetchPromise;
      }
      return jsonResponse({
        events: url.includes("include=past")
          ? [OLD_MIXER, SUMMIT, DEMO_DAY]
          : [SUMMIT, DEMO_DAY],
      });
    });

    fireEvent.click(retryButton);

    // A loading notice appears while retrying (in the Past section).
    expect(await screen.findByText("Loading past Events…")).toBeInTheDocument();

    // Resolve the retry fetch.
    resolveRetryFetch!(null);

    // The past Events now load successfully.
    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: "Old Founders Mixer",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("computes the header count over both past and upcoming when past is shown, and over upcoming only otherwise", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      jsonResponse({
        events: url.includes("include=past")
          ? [OLD_MIXER, SUMMIT, DEMO_DAY]
          : [SUMMIT, DEMO_DAY],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Diary />);

    // Initial: 2 Upcoming events.
    expect(await screen.findByText("2 Events")).toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: SHOW_PAST_LABEL });
    fireEvent.click(toggle);

    // After showing past: 3 total (1 Past + 2 Upcoming).
    expect(await screen.findByText("3 Events")).toBeInTheDocument();

    fireEvent.click(toggle);

    // Back to 2 (Upcoming only).
    expect(await screen.findByText("2 Events")).toBeInTheDocument();
  });
});
