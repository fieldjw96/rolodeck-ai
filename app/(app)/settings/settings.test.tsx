import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LOAD_ERROR_MESSAGE, SAVED_MESSAGE, Settings } from "./settings";

const EMPTY_BODY = {
  sectors: [],
  stages: [],
  area: "Bay Area",
  excluded_sectors: [],
};

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

/** Sectors and Excluded sectors both list every Sector, so a checkbox is only unambiguous
 * once scoped to the `fieldset` it lives in. */
function sectorsGroup() {
  return screen.getByRole("group", { name: "Sectors" });
}

function excludedSectorsGroup() {
  return screen.getByRole("group", { name: "Excluded sectors" });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings", () => {
  it("loads the owner's stated preferences and checks the boxes that apply", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(200, {
          sectors: ["ai-ml"],
          stages: ["seed"],
          area: "Bay Area",
          excluded_sectors: ["security"],
        }),
      ),
    );

    render(<Settings />);

    await screen.findByRole("checkbox", { name: "Seed" });

    expect(
      within(sectorsGroup()).getByRole("checkbox", { name: "AI / ML" }),
    ).toBeChecked();
    expect(
      within(excludedSectorsGroup()).getByRole("checkbox", {
        name: "Security",
      }),
    ).toBeChecked();
    expect(
      within(sectorsGroup()).getByRole("checkbox", { name: "Security" }),
    ).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Seed" })).toBeChecked();
  });

  it("offers every stated Stage and never `not-stated`, which is not a stage to prefer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(200, EMPTY_BODY)),
    );

    render(<Settings />);
    await screen.findByRole("checkbox", { name: "Seed" });

    const stages = within(screen.getByRole("group", { name: "Stages" }));

    expect(
      stages
        .getAllByRole("checkbox")
        .map((box) => box.parentElement?.textContent),
    ).toEqual(["Pre-seed", "Seed", "Series A", "Series B+", "Growth"]);
    expect(
      screen.queryByRole("checkbox", { name: "Not stated" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/not.stated/i)).not.toBeInTheDocument();
  });

  it("shows an explicit error when the load fails, rather than staying blank", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response),
    );

    render(<Settings />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      LOAD_ERROR_MESSAGE,
    );
  });

  it("checking a Sector as excluded unchecks it as stated, and the reverse", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(200, EMPTY_BODY)),
    );

    render(<Settings />);
    await screen.findByRole("checkbox", { name: "Seed" });

    const stated = within(sectorsGroup()).getByRole("checkbox", {
      name: "AI / ML",
    });
    const excluded = within(excludedSectorsGroup()).getByRole("checkbox", {
      name: "AI / ML",
    });

    fireEvent.click(stated);
    expect(stated).toBeChecked();

    fireEvent.click(excluded);
    expect(excluded).toBeChecked();
    expect(stated).not.toBeChecked();
  });

  it("saves the form via PUT /api/user-profile and shows a confirmation", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return jsonResponse(200, JSON.parse(init.body as string) as unknown);
      }
      return jsonResponse(200, EMPTY_BODY);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<Settings />);
    await screen.findByRole("checkbox", { name: "Seed" });

    fireEvent.click(
      within(sectorsGroup()).getByRole("checkbox", { name: "Fintech" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    expect(await screen.findByRole("status")).toHaveTextContent(SAVED_MESSAGE);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/user-profile",
      expect.objectContaining({ method: "PUT" }),
    );
  });

  it("shows the rejection naming the offending field when the save is a 422", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return jsonResponse(422, {
          error: "invalid request",
          field: "excluded_sectors",
          reason: "cannot list a Sector as both stated and excluded: fintech",
        });
      }
      return jsonResponse(200, EMPTY_BODY);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<Settings />);
    await screen.findByRole("checkbox", { name: "Seed" });

    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "excluded_sectors",
    );
  });
});

/**
 * Area is a choice between two answers, not a box. The box was the bug: only the spelling
 * "bay area" did anything, so a User who typed "San Francisco" got a worldwide Diary and
 * stating an area was worse than stating nothing. See Ticket #375.
 */
describe("Settings, on Area", () => {
  const BAY_AREA_DESCRIPTION =
    "Known non-Bay-Area companies are left out of your Deck; companies with no location still appear, after Bay Area ones. The Diary shows Bay Area Events.";
  const NOT_SET_DESCRIPTION =
    "Your Deck is not filtered or ordered by place. The Diary still shows Bay Area Events.";

  /** Serves `body` on the `GET`, and echoes any `PUT` back the way the real route does. */
  function stubFetch(body: unknown) {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return jsonResponse(200, JSON.parse(init.body as string) as unknown);
      }
      return jsonResponse(200, body);
    });
    vi.stubGlobal("fetch", fetchMock);

    return fetchMock;
  }

  /** The body of the last `PUT` the component sent. */
  function lastPutBody(fetchMock: ReturnType<typeof stubFetch>): unknown {
    const put = fetchMock.mock.calls
      .filter(([, init]) => init?.method === "PUT")
      .at(-1);

    return JSON.parse(put?.[1]?.body as string) as unknown;
  }

  async function renderSettings(area: string | null) {
    const fetchMock = stubFetch({ ...EMPTY_BODY, area });

    render(<Settings />);
    await screen.findByRole("checkbox", { name: "Seed" });

    return fetchMock;
  }

  it("checks Bay Area for a stored Bay Area", async () => {
    await renderSettings("Bay Area");

    expect(screen.getByRole("radio", { name: "Bay Area" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Not set" })).not.toBeChecked();
  });

  it("checks Not set for a stored null, rather than leaving neither chosen", async () => {
    await renderSettings(null);

    expect(screen.getByRole("radio", { name: "Not set" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Bay Area" })).not.toBeChecked();
  });

  it("sends area: 'Bay Area' when Bay Area is chosen", async () => {
    const fetchMock = await renderSettings(null);

    fireEvent.click(screen.getByRole("radio", { name: "Bay Area" }));
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await screen.findByRole("status");
    expect(lastPutBody(fetchMock)).toMatchObject({ area: "Bay Area" });
  });

  it("sends area: null when Not set is chosen", async () => {
    const fetchMock = await renderSettings("Bay Area");

    fireEvent.click(screen.getByRole("radio", { name: "Not set" }));
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await screen.findByRole("status");
    expect(lastPutBody(fetchMock)).toMatchObject({ area: null });
  });

  it("offers no text box to type a third area into", async () => {
    await renderSettings("Bay Area");

    expect(screen.queryByRole("textbox", { name: "Area" })).toBeNull();
  });

  it("says what each choice does to the Deck and to the Diary", async () => {
    await renderSettings(null);

    expect(screen.getByText(BAY_AREA_DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByText(NOT_SET_DESCRIPTION)).toBeInTheDocument();

    // Pointed at by the radio each one belongs to, so a screen reader reads it with the choice
    // rather than as loose prose beside it.
    expect(
      screen.getByRole("radio", { name: "Bay Area" }),
    ).toHaveAccessibleDescription(BAY_AREA_DESCRIPTION);
    expect(
      screen.getByRole("radio", { name: "Not set" }),
    ).toHaveAccessibleDescription(NOT_SET_DESCRIPTION);
  });
});
