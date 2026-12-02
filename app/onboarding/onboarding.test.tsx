import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SAVE_ERROR_MESSAGE, Onboarding } from "./onboarding";

const push = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
}));

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function sectorsGroup() {
  return screen.getByRole("group", { name: /sectors/i });
}

function stagesGroup() {
  return screen.getByRole("group", { name: /stages/i });
}

function areaRadio(name: "Bay Area" | "Not set") {
  return screen.getByRole("radio", { name });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  push.mockClear();
});

describe("Onboarding", () => {
  it("defaults every Sector and every stated Stage to checked", () => {
    render(<Onboarding />);

    for (const checkbox of within(sectorsGroup()).getAllByRole("checkbox")) {
      expect(checkbox).toBeChecked();
    }
    for (const checkbox of within(stagesGroup()).getAllByRole("checkbox")) {
      expect(checkbox).toBeChecked();
    }
  });

  it("presents Sectors and Stages as two distinguishable groups, each naming what it does", () => {
    render(<Onboarding />);

    expect(
      screen.getByRole("group", { name: /sectors.*reorders your deck/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("group", { name: /stages.*reorders your deck/i }),
    ).toBeInTheDocument();
  });

  it("never offers `not-stated`, which is not a Stage to prefer", () => {
    render(<Onboarding />);

    expect(
      within(stagesGroup())
        .getAllByRole("checkbox")
        .map((box) => box.parentElement?.textContent),
    ).toEqual(["Pre-seed", "Seed", "Series A", "Series B+", "Growth"]);
    expect(
      screen.queryByRole("checkbox", { name: "Not stated" }),
    ).not.toBeInTheDocument();
  });

  it("saves exactly what is checked via PUT /api/user-profile, defaulting area to Bay Area and no exclusion of its own, then moves on to the Deck", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      jsonResponse(200, JSON.parse(init?.body as string) as unknown),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Onboarding />);

    fireEvent.click(
      within(sectorsGroup()).getByRole("checkbox", { name: "Fintech" }),
    );
    fireEvent.click(
      within(stagesGroup()).getByRole("checkbox", { name: "Growth" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await vi.waitFor(() => {
      expect(push).toHaveBeenCalledWith("/deck");
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/user-profile",
      expect.objectContaining({ method: "PUT" }),
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      sectors: string[];
      stages: string[];
      area: string | null;
      excluded_sectors: string[];
    };

    expect(body.sectors).not.toContain("fintech");
    expect(body.stages).not.toContain("growth");
    expect(body.area).toBe("Bay Area");
    expect(body.excluded_sectors).toEqual([]);
  });

  it("skips in one click, saving every preference empty except the Area radio's current value", async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      jsonResponse(200, JSON.parse(init?.body as string) as unknown),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<Onboarding />);

    // Checked state is untouched: Skip is a different claim from unchecking everything by hand.
    fireEvent.click(screen.getByRole("button", { name: /skip/i }));

    await vi.waitFor(() => {
      expect(push).toHaveBeenCalledWith("/deck");
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as {
      sectors: string[];
      stages: string[];
      area: string | null;
      excluded_sectors: string[];
    };

    expect(body).toEqual({
      sectors: [],
      stages: [],
      area: "Bay Area",
      excluded_sectors: [],
    });
  });

  it("shows an explicit error and stays on the screen when saving fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response),
    );

    render(<Onboarding />);
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      SAVE_ERROR_MESSAGE,
    );
    expect(push).not.toHaveBeenCalled();
  });
});

/**
 * A new User who has not thought about place should start on a Bay Area Deck rather than on
 * whatever the newest ingested row happens to be, so unlike Sectors and Stages, Area defaults
 * to a stated choice rather than to "nothing stated". See Ticket #423 and docs/adr/0011.
 */
describe("Onboarding, on Area", () => {
  const BAY_AREA_DESCRIPTION =
    "Known non-Bay-Area companies are left out of your Deck; companies with no location still appear, after Bay Area ones. The Diary shows Bay Area Events.";
  const NOT_SET_DESCRIPTION =
    "Your Deck is not filtered or ordered by place. The Diary still shows Bay Area Events.";

  function stubPut() {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      jsonResponse(200, JSON.parse(init?.body as string) as unknown),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function lastPutBody(fetchMock: ReturnType<typeof stubPut>): {
    sectors: string[];
    stages: string[];
    area: string | null;
    excluded_sectors: string[];
  } {
    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    return JSON.parse(init.body as string) as {
      sectors: string[];
      stages: string[];
      area: string | null;
      excluded_sectors: string[];
    };
  }

  it("defaults the Area radio to Bay Area, checked on first render", () => {
    render(<Onboarding />);

    expect(areaRadio("Bay Area")).toBeChecked();
    expect(areaRadio("Not set")).not.toBeChecked();
  });

  it("says what each Area choice does to the Deck and to the Diary", () => {
    render(<Onboarding />);

    expect(screen.getByText(BAY_AREA_DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByText(NOT_SET_DESCRIPTION)).toBeInTheDocument();
    expect(areaRadio("Bay Area")).toHaveAccessibleDescription(
      BAY_AREA_DESCRIPTION,
    );
    expect(areaRadio("Not set")).toHaveAccessibleDescription(
      NOT_SET_DESCRIPTION,
    );
  });

  it("sends area: null on Save once Not set is chosen", async () => {
    const fetchMock = stubPut();
    render(<Onboarding />);

    fireEvent.click(areaRadio("Not set"));
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await vi.waitFor(() => {
      expect(push).toHaveBeenCalledWith("/deck");
    });

    expect(lastPutBody(fetchMock).area).toBeNull();
  });

  it("carries Not set through Skip, rather than overwriting it with the default", async () => {
    const fetchMock = stubPut();
    render(<Onboarding />);

    fireEvent.click(areaRadio("Not set"));
    fireEvent.click(screen.getByRole("button", { name: /skip/i }));

    await vi.waitFor(() => {
      expect(push).toHaveBeenCalledWith("/deck");
    });

    expect(lastPutBody(fetchMock)).toEqual({
      sectors: [],
      stages: [],
      area: null,
      excluded_sectors: [],
    });
  });
});
