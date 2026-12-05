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
  KEPT_ATTENDING_LABEL,
  LOAD_ERROR_MESSAGE,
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
  past: false,
};

const OLD_MIXER: DiaryEntry = {
  id: "33333333-3333-3333-3333-333333333333",
  name: "Old Founders Mixer",
  start_date: "2026-01-01",
  start_time: null,
  end_date: null,
  location: null,
  url: "https://example.com/old-mixer",
  important: false,
  kept_companies: [],
  past: true,
};

function jsonResponse(body: unknown): Response {
  return { ok: true, json: async () => body } as Response;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Diary", () => {
  it("lists every Event from GET /api/events, in the order it arrives", async () => {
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

  it("marks an important Event in words, naming the Kept companies, and leaves the rest unmarked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ events: [SUMMIT, DEMO_DAY] })),
    );

    render(<Diary />);

    const [summit, demoDay] = await screen.findAllByRole("article");

    expect(within(summit!).getByText(`${KEPT_ATTENDING_LABEL}:`)).toBeVisible();
    expect(summit).toHaveTextContent("Quiet Co, Sprocket");
    expect(within(demoDay!).queryByText(`${KEPT_ATTENDING_LABEL}:`)).toBeNull();
    expect(summit!.className).not.toBe(demoDay!.className);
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

    const headings = await screen.findAllByRole("heading", { level: 2 });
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
