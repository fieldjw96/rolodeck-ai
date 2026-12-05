import { readFileSync } from "node:fs";
import path from "node:path";

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Founder } from "../../db/profile-input";
import {
  EMPTY_EVENTS_TAB_MESSAGE,
  EMPTY_NEWS_TAB_MESSAGE,
  EVENTS_TAB_ERROR_MESSAGE,
  firstSentence,
  hiringBadgeText,
  initialsOf,
  LOADING_ROLES_TAB_MESSAGE,
  NEWS_TAB_ERROR_MESSAGE,
  NO_JOB_BOARD_MESSAGE,
  NO_OPEN_ROLES_MESSAGE,
  ProfileCard,
  ROLES_FETCH_TIMEOUT_MS,
  ROLES_TAB_ERROR_MESSAGE,
  type EventsTabEvent,
  type NewsTabArticle,
} from "./profile-card";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown): Response {
  return { ok: true, json: async () => body } as Response;
}

const SAMPLE_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

describe("a Profile card", () => {
  it("leads with the name as the heading, at the level the page asks for", () => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={1}
        name="Acme"
        description="Widgets, but faster."
        sector="Hardware"
        stage="Seed"
      />,
    );

    expect(
      screen.getByRole("heading", { level: 1, name: "Acme" }),
    ).toBeInTheDocument();

    cleanup();

    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={2}
        name="Acme"
        sector="Hardware"
        stage="Seed"
      />,
    );

    expect(
      screen.getByRole("heading", { level: 2, name: "Acme" }),
    ).toBeInTheDocument();
  });

  // The Ticket's complaint about the unstyled build: `Sector` and `Stage` sat on their own
  // lines above their values, four lines of equal weight. Each is now a term paired with its
  // definition, which is what the styling then leans on.
  it.each([
    ["Sector", "Hardware"],
    ["Stage", "Seed"],
  ])("pairs %s with its value on the compact card", (label, value) => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        compact
        headingLevel={1}
        name="Acme"
        description="Widgets, but faster."
        sector="Hardware"
        stage="Seed"
      />,
    );

    const term = screen.getByText(label);

    expect(term.tagName).toBe("DT");
    expect(term.nextElementSibling?.tagName).toBe("DD");
    expect(term.nextElementSibling).toHaveTextContent(value);
  });

  it("renders a `not-stated` stage as `Not stated`, set apart from a stated one", () => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={1}
        name="Stated"
        sector="Hardware"
        stage="seed"
      />,
    );
    const stated = screen.getByText("Stage").nextElementSibling;

    cleanup();

    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={1}
        name="Unstated"
        sector="Hardware"
        stage="not-stated"
      />,
    );
    const unstated = screen.getByText("Stage").nextElementSibling;

    expect(unstated?.tagName).toBe("DD");
    expect(unstated).toHaveTextContent(/^Not stated$/);
    expect(screen.queryByText("not-stated")).not.toBeInTheDocument();
    // Visibly distinct: the unstated value carries a class the stated one does not.
    expect(unstated?.className).not.toBe(stated?.className);
    expect(stated?.className).not.toBe("");
  });

  it("shows the Sector and Stage as words, not as their stored slugs", () => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={1}
        name="Acme"
        sector="saas-enterprise"
        stage="series-b-plus"
      />,
    );

    expect(screen.getByText("Enterprise SaaS")).toBeInTheDocument();
    expect(screen.getByText("Series B+")).toBeInTheDocument();
    expect(screen.queryByText("saas-enterprise")).not.toBeInTheDocument();
    expect(screen.queryByText("series-b-plus")).not.toBeInTheDocument();
  });

  it("renders no description when there is none to render", () => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={2}
        name="Acme"
        sector="Hardware"
        stage="Seed"
      />,
    );

    expect(screen.queryByText("Widgets, but faster.")).not.toBeInTheDocument();
    expect(screen.getByText("Hardware")).toBeInTheDocument();
  });

  it("renders a description carrying markup-looking text as literal words, never as markup", () => {
    const withMarkup = '<img src=x onerror="alert(1)">Still just words.';

    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={2}
        name="Acme"
        description={withMarkup}
        sector="Hardware"
        stage="Seed"
      />,
    );

    expect(screen.getByText(withMarkup)).toBeInTheDocument();
    // A real <img> parsed from this string would be an element, not text.
    expect(document.querySelector("img")).toBeNull();
  });

  it("pairs Location with its value when the Profile states one", () => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={1}
        name="Acme"
        sector="Hardware"
        stage="Seed"
        location="San Francisco, CA"
      />,
    );

    const term = screen.getByText("Location");

    expect(term.tagName).toBe("DT");
    expect(term.nextElementSibling?.tagName).toBe("DD");
    expect(term.nextElementSibling).toHaveTextContent("San Francisco, CA");
  });

  it.each([
    ["null, because the Profile's location is unknown", null],
    ["undefined, because the caller reads no location at all", undefined],
  ])("renders no Location field when it is %s", (_description, location) => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        headingLevel={1}
        name="Acme"
        sector="Hardware"
        stage="Seed"
        location={location}
      />,
    );

    expect(screen.queryByText("Location")).not.toBeInTheDocument();
  });
});

// Shaped after the real rows the Ticket names: Versive's two founders state full biographies
// and both links, Mulligan's state LinkedIn only, and Tailornova's one founder has a
// biography that reads exactly "Retired", beside no company LinkedIn and no X.
const versive: Founder[] = [
  {
    name: "Ada Quinn",
    role: "CEO",
    bio: "Previously led platform engineering at a payments company.",
    linkedin: "https://www.linkedin.com/in/ada-quinn",
    twitter: "https://x.com/adaquinn",
  },
  {
    name: "Ben Ortiz",
    role: "CTO",
    bio: "Built distributed storage systems for a decade.",
    linkedin: "https://www.linkedin.com/in/ben-ortiz",
    twitter: "https://x.com/benortiz",
  },
];

const mulligan: Founder[] = [
  {
    name: "Cara Lind",
    role: "Co-founder",
    linkedin: "https://www.linkedin.com/in/cara-lind",
  },
  {
    name: "Dev Rao",
    role: "Co-founder",
    linkedin: "https://www.linkedin.com/in/dev-rao",
  },
];

const tailornova: Founder[] = [
  { name: "Elena Marsh", role: "Founder", bio: "Retired" },
];

function renderFull(
  overrides: Partial<Parameters<typeof ProfileCard>[0]> = {},
) {
  return render(
    <ProfileCard
      id={SAMPLE_ID}
      headingLevel={1}
      name="Versive"
      description="Security analytics for the enterprise."
      sector="B2B"
      stage="seed"
      website="https://versive.example"
      founders={versive}
      links={{ linkedin: "https://www.linkedin.com/company/versive" }}
      {...overrides}
    />,
  );
}

function tabNames(): string[] {
  return screen.getAllByRole("tab").map((tab) => tab.textContent ?? "");
}

describe("the full card", () => {
  it("shows Company, Team and Contact tabs, in that order, and opens on Company", () => {
    renderFull();

    expect(tabNames()).toEqual(["Company", "Team", "Roles", "Contact"]);
    expect(screen.getByRole("tab", { name: "Company" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("shows exactly one panel at a time, associated with its tab", () => {
    renderFull();

    const panels = screen.getAllByRole("tabpanel");
    expect(panels).toHaveLength(1);
    expect(panels[0]).toHaveAccessibleName("Company");

    fireEvent.click(screen.getByRole("tab", { name: "Contact" }));

    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
    const contact = screen.getByRole("tabpanel", { name: "Contact" });
    expect(screen.getByRole("tab", { name: "Contact" })).toHaveAttribute(
      "aria-controls",
      contact.id,
    );
  });

  it("puts the name and the one-line description in the header", () => {
    renderFull();

    expect(
      screen.getByRole("heading", { level: 1, name: "Versive" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Security analytics for the enterprise."),
    ).toBeInTheDocument();
  });

  it("puts the first sentence in the header and the longer description on the Company panel", () => {
    const description =
      "Security analytics for the enterprise. Versive finds threats in network data before they become breaches.";
    renderFull({ description });

    const header = screen
      .getByRole("heading", { level: 1, name: "Versive" })
      .closest("header");
    expect(header).toHaveTextContent(
      /^VersiveSecurity analytics for the enterprise\.$/,
    );
    expect(
      within(screen.getByRole("tabpanel", { name: "Company" })).getByText(
        description,
      ),
    ).toBeInTheDocument();
  });

  it("does not repeat a one-sentence description on the Company panel", () => {
    renderFull();

    expect(
      within(screen.getByRole("tabpanel", { name: "Company" })).queryByText(
        "Security analytics for the enterprise.",
      ),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["Widgets, but faster.", "Widgets, but faster."],
    ["No full stop at all", "No full stop at all"],
    ["  One. Two! Three?  ", "One."],
    ["Version 2.0 ships today. More soon.", "Version 2.0 ships today."],
  ])("takes %j's first sentence as %j", (description, expected) => {
    expect(firstSentence(description)).toBe(expected);
  });

  it("shows the founders as initials above the tabs, with a count beside them", () => {
    renderFull();

    const strip = screen.getByRole("list", { name: "Founders" });
    const circles = within(strip).getAllByRole("img");

    expect(circles.map((circle) => circle.textContent)).toEqual(["AQ", "BO"]);
    expect(circles[0]).toHaveAccessibleName("Ada Quinn");
    expect(screen.getByText("2 founders")).toBeInTheDocument();
  });

  it("shows Stage as the only figure on the Company panel, then the sector", () => {
    renderFull();

    const panel = screen.getByRole("tabpanel", { name: "Company" });

    expect(
      within(panel).getByText("Stage", { selector: "dt" }).nextElementSibling,
    ).toHaveTextContent("Seed");

    // Founded and Team used to sit here and could only ever read "Not stated": no Source
    // stores either, so no caller passed either, and the card asserted its own emptiness
    // twice on every Profile. The founders themselves are the Team *tab*, which is a
    // different thing and still there.
    expect(
      within(panel).queryByText("Founded", { selector: "dt" }),
    ).not.toBeInTheDocument();
    expect(
      within(panel).queryByText("Team", { selector: "dt" }),
    ).not.toBeInTheDocument();

    expect(
      within(within(panel).getByRole("list", { name: "Sectors" })).getByText(
        "B2B",
      ),
    ).toBeInTheDocument();
  });

  it("names every Source that found the company on the Company panel", () => {
    renderFull({ sources: ["ycombinator", "pear"] });

    expect(
      within(screen.getByRole("tabpanel", { name: "Company" })).getByText(
        "Listed by: Pear VC, Y Combinator",
      ),
    ).toBeInTheDocument();
  });

  it("says nothing about Sources where the caller passes none", () => {
    renderFull();

    expect(screen.queryByText(/Listed by/)).not.toBeInTheDocument();

    renderFull({ sources: [] });

    expect(screen.queryByText(/Listed by/)).not.toBeInTheDocument();
  });

  it("shows the Sectors chip and Stage figure as words, not as their stored slugs", () => {
    renderFull({ sector: "saas-enterprise", stage: "series-b-plus" });

    const panel = screen.getByRole("tabpanel", { name: "Company" });

    expect(
      within(within(panel).getByRole("list", { name: "Sectors" })).getByText(
        "Enterprise SaaS",
      ),
    ).toBeInTheDocument();
    expect(
      within(panel).getByText("Stage", { selector: "dt" }).nextElementSibling,
    ).toHaveTextContent("Series B+");
    expect(screen.queryByText("saas-enterprise")).not.toBeInTheDocument();
    expect(screen.queryByText("series-b-plus")).not.toBeInTheDocument();
  });

  it("shows a View on a16z speedrun link on the Company tab when links.sourcePage is set", () => {
    renderFull({
      links: {
        linkedin: "https://www.linkedin.com/company/versive",
        sourcePage: "https://speedrun.a16z.com/companies/versive",
      },
    });

    const panel = screen.getByRole("tabpanel", { name: "Company" });
    const link = within(panel).getByRole("link", {
      name: "View on a16z speedrun",
    });

    expect(link).toHaveAttribute(
      "href",
      "https://speedrun.a16z.com/companies/versive",
    );
  });

  it("shows no sourcePage link on the Company tab when links states none", () => {
    renderFull({
      links: { linkedin: "https://www.linkedin.com/company/versive" },
    });

    const panel = screen.getByRole("tabpanel", { name: "Company" });

    expect(panel).not.toHaveTextContent("View on");
  });

  it("lists each founder on the Team panel with their name, role and biography", () => {
    renderFull();

    fireEvent.click(screen.getByRole("tab", { name: "Team" }));
    const panel = screen.getByRole("tabpanel", { name: "Team" });
    const rows = within(panel).getAllByRole("listitem");

    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(
      "AQAda QuinnCEOPreviously led platform engineering at a payments company.",
    );
  });

  it('renders a founder whose biography is just "Retired" as it was stated', () => {
    renderFull({
      name: "Tailornova",
      founders: tailornova,
      links: null,
      stage: "not-stated",
    });

    fireEvent.click(screen.getByRole("tab", { name: "Team" }));

    expect(screen.getByText("Retired")).toBeInTheDocument();
  });

  it("renders a founder with no biography as their name and role and nothing else", () => {
    renderFull({ founders: mulligan });

    fireEvent.click(screen.getByRole("tab", { name: "Team" }));
    const [row] = within(
      screen.getByRole("tabpanel", { name: "Team" }),
    ).getAllByRole("listitem");
    const lines = row?.querySelector("div")?.children ?? [];

    // Two lines, name then role: no empty element where the biography would sit.
    expect(Array.from(lines).map((line) => line.textContent)).toEqual([
      "Cara Lind",
      "Co-founder",
    ]);
  });

  it("lists the company's own links, then each founder's, on the Contact panel", () => {
    renderFull();

    fireEvent.click(screen.getByRole("tab", { name: "Contact" }));
    const panel = screen.getByRole("tabpanel", { name: "Contact" });
    const company = within(panel).getByRole("list", { name: "Company links" });

    expect(
      within(company)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Website", "https://versive.example"],
      ["LinkedIn", "https://www.linkedin.com/company/versive"],
    ]);

    const ada = within(panel).getByRole("list", { name: "Ada Quinn's links" });
    expect(
      within(ada)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["LinkedIn", "X"]);
  });

  it("says plainly, per founder, when a founder states no public profile", () => {
    renderFull({ founders: tailornova, links: null });

    fireEvent.click(screen.getByRole("tab", { name: "Contact" }));
    const panel = screen.getByRole("tabpanel", { name: "Contact" });

    expect(
      within(panel).getByRole("link", { name: "Website" }),
    ).toBeInTheDocument();
    expect(
      within(panel).getAllByText("No public profile stated."),
    ).toHaveLength(1);
  });

  it.each([
    ["null", null],
    ["absent", undefined],
  ])(
    "shows no founder strip and no Team tab when founders are %s",
    (_description, founders) => {
      renderFull({ founders });

      expect(
        screen.queryByRole("list", { name: "Founders" }),
      ).not.toBeInTheDocument();
      expect(tabNames()).toEqual(["Company", "Roles", "Contact"]);

      fireEvent.click(screen.getByRole("tab", { name: "Contact" }));
      expect(screen.getByRole("link", { name: "LinkedIn" })).toHaveAttribute(
        "href",
        "https://www.linkedin.com/company/versive",
      );
    },
  );

  it("says so when neither the company nor anyone behind it states a link", () => {
    renderFull({ founders: null, links: null, website: null });

    fireEvent.click(screen.getByRole("tab", { name: "Contact" }));

    expect(screen.getByText("No company links stated.")).toBeInTheDocument();
  });

  it("still renders a `not-stated` stage as Not stated, set apart", () => {
    renderFull({ stage: "seed" });
    const stated = screen.getByText("Stage").nextElementSibling;

    cleanup();
    renderFull({ stage: "not-stated" });
    const unstated = screen.getByText("Stage").nextElementSibling;

    expect(unstated).toHaveTextContent(/^Not stated$/);
    expect(screen.queryByText("not-stated")).not.toBeInTheDocument();
    expect(unstated?.className).not.toBe(stated?.className);
  });

  it("renders no image anywhere", () => {
    const { container } = renderFull();

    expect(container.querySelector("img")).toBeNull();
  });
});

const sampleNews: NewsTabArticle[] = [
  {
    id: "n1",
    title: "Versive raises a seed round",
    url: "https://news.example/versive-seed",
    publishedAt: "2026-09-15T12:00:00.000Z",
    sourceName: "TechCrunch",
  },
  {
    id: "n2",
    title: "Versive launches a new product",
    url: "https://news.example/versive-launch",
    publishedAt: "2026-08-01T12:00:00.000Z",
    sourceName: "The Example Times",
  },
];

const sampleEvents: EventsTabEvent[] = [
  {
    id: "e1",
    name: "Security Summit",
    url: "https://example.com/security-summit",
    startDate: "2026-10-01",
    startTime: null,
    endDate: "2026-10-02",
    location: "San Francisco, CA",
  },
  {
    id: "e2",
    name: "Analytics Meetup",
    url: "https://example.com/analytics-meetup",
    startDate: "2026-11-01",
    startTime: null,
    endDate: null,
    location: null,
  },
];

describe("the News and Events tabs", () => {
  it("adds News and Events tabs after Contact exactly when the props are passed", () => {
    renderFull({
      news: { status: "ready", items: [] },
      events: { status: "ready", items: [] },
    });

    expect(tabNames()).toEqual([
      "Company",
      "Team",
      "Roles",
      "Contact",
      "News",
      "Events",
    ]);
  });

  it("lists each article's title linked to its URL, its source and its date", () => {
    renderFull({ news: { status: "ready", items: sampleNews } });

    fireEvent.click(screen.getByRole("tab", { name: "News" }));
    const panel = screen.getByRole("tabpanel", { name: "News" });
    const [first] = within(panel).getAllByRole("listitem");

    expect(
      within(first!).getByRole("link", {
        name: "Versive raises a seed round",
      }),
    ).toHaveAttribute("href", "https://news.example/versive-seed");
    expect(within(first!).getByText("TechCrunch")).toBeInTheDocument();
    expect(within(first!).getByText("Sep 15, 2026")).toBeInTheDocument();
  });

  it("lists each Event's name linked to its URL, its dates and its location", () => {
    renderFull({ events: { status: "ready", items: sampleEvents } });

    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    const panel = screen.getByRole("tabpanel", { name: "Events" });
    const [first, second] = within(panel).getAllByRole("listitem");

    expect(
      within(first!).getByRole("link", { name: "Security Summit" }),
    ).toHaveAttribute("href", "https://example.com/security-summit");
    expect(within(first!).getByText("Thu, Oct 1, 2026")).toBeInTheDocument();
    expect(within(first!).getByText("Fri, Oct 2, 2026")).toBeInTheDocument();
    expect(within(first!).getByText("San Francisco, CA")).toBeInTheDocument();

    // A single-day Event states its date once, not as a range of the same day twice.
    expect(within(second!).getByText("Sun, Nov 1, 2026")).toBeInTheDocument();
    expect(within(second!).queryAllByText("Sun, Nov 1, 2026")).toHaveLength(1);
  });

  it("shows an Event's stated start time beside its date, and shows the date alone without one", () => {
    renderFull({
      events: {
        status: "ready",
        items: [
          { ...sampleEvents[0]!, startTime: "18:00", endDate: null },
          sampleEvents[1]!,
        ],
      },
    });

    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    const panel = screen.getByRole("tabpanel", { name: "Events" });
    const [timed, untimed] = within(panel).getAllByRole("listitem");

    // The same `<date> · <time>` the Diary writes, through the same formatter, and the machine
    // form carries the local time rather than an instant.
    const start = within(timed!).getByText("Thu, Oct 1, 2026 · 6:00 PM");
    expect(start).toHaveAttribute("datetime", "2026-10-01T18:00");

    // An Event whose Source stated only a date reads exactly as it did before the field.
    const dateOnly = within(untimed!).getByText("Sun, Nov 1, 2026");
    expect(dateOnly).toHaveAttribute("datetime", "2026-11-01");
    expect(within(untimed!).queryByText(/·/)).toBeNull();
  });

  it("says plainly when there is no News or no upcoming Events, rather than a blank panel", () => {
    renderFull({
      news: { status: "ready", items: [] },
      events: { status: "ready", items: [] },
    });

    fireEvent.click(screen.getByRole("tab", { name: "News" }));
    expect(screen.getByText(EMPTY_NEWS_TAB_MESSAGE)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    expect(screen.getByText(EMPTY_EVENTS_TAB_MESSAGE)).toBeInTheDocument();
  });

  it("shows an error in the News or Events tab alone, leaving the Company tab working", () => {
    renderFull({
      news: { status: "error" },
      events: { status: "error" },
    });

    fireEvent.click(screen.getByRole("tab", { name: "News" }));
    expect(screen.getByRole("alert")).toHaveTextContent(NEWS_TAB_ERROR_MESSAGE);

    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      EVENTS_TAB_ERROR_MESSAGE,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Company" }));
    expect(
      screen.getByRole("heading", { level: 1, name: "Versive" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("the Roles tab", () => {
  it("lists each open role: title linked to its url, location, type, an Internship tag, and a relative posted date", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          roles: [
            {
              title: "Platform Engineer",
              location: "San Francisco, CA",
              employment_type: "full-time",
              is_internship: false,
              url: "https://jobs.lever.co/acme/platform-engineer",
              posted_at: new Date().toISOString(),
            },
            {
              title: "Summer Intern",
              location: null,
              employment_type: "unknown",
              is_internship: true,
              url: "https://jobs.lever.co/acme/summer-intern",
              posted_at: null,
            },
          ],
          has_board: true,
        }),
      ),
    );

    renderFull();
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));

    const link = await screen.findByRole("link", {
      name: "Platform Engineer",
    });

    expect(link).toHaveAttribute(
      "href",
      "https://jobs.lever.co/acme/platform-engineer",
    );
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("San Francisco, CA")).toBeInTheDocument();
    expect(screen.getByText("Full-time")).toBeInTheDocument();
    expect(screen.getByText(/^Posted /)).toBeInTheDocument();

    expect(
      screen.getByRole("link", { name: "Summer Intern" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Internship")).toBeInTheDocument();

    expect(screen.getByRole("tab", { name: "Roles (2)" })).toBeInTheDocument();
  });

  it("reads 'No open roles found on this company's job board' when the board lists nothing open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ roles: [], has_board: true })),
    );

    renderFull();
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));

    expect(await screen.findByText(NO_OPEN_ROLES_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Roles (0)" })).toBeInTheDocument();
  });

  it("reads 'No job board found' when neither the Company Profile nor any Sibling has one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ roles: [], has_board: false })),
    );

    renderFull();
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));

    expect(await screen.findByText(NO_JOB_BOARD_MESSAGE)).toBeInTheDocument();
  });

  it("shows a loading message before the fetch settles", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );

    renderFull();
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));

    expect(screen.getByText(LOADING_ROLES_TAB_MESSAGE)).toBeInTheDocument();
  });

  it("shows an error, as an alert, when the fetch fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response),
    );

    renderFull();
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      ROLES_TAB_ERROR_MESSAGE,
    );
  });

  it("fetches from GET /api/profiles/:id/roles exactly once, reselecting the tab once it is ready", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ roles: [], has_board: false }),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderFull();
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
    await screen.findByText(NO_JOB_BOARD_MESSAGE);

    fireEvent.click(screen.getByRole("tab", { name: "Company" }));
    fireEvent.click(screen.getByRole("tab", { name: "Roles (0)" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/profiles/${SAMPLE_ID}/roles`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("recovers after leaving Roles mid-fetch and reselecting it, rather than sticking on Loading", async () => {
    const fetchMock = vi
      .fn()
      // The first request never settles, standing in for one left in flight when the tab is
      // reselected elsewhere; the second is what the reselect above should start.
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockImplementationOnce(async () =>
        jsonResponse({ roles: [], has_board: false }),
      );
    vi.stubGlobal("fetch", fetchMock);

    renderFull();
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
    expect(screen.getByText(LOADING_ROLES_TAB_MESSAGE)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Company" }));
    fireEvent.click(screen.getByRole("tab", { name: "Roles" }));

    expect(await screen.findByText(NO_JOB_BOARD_MESSAGE)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows an error when a fetch that never settles is aborted at the timeout", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(
                  new DOMException("The operation was aborted.", "AbortError"),
                );
              });
            }),
        ),
      );

      renderFull();
      fireEvent.click(screen.getByRole("tab", { name: "Roles" }));
      expect(screen.getByText(LOADING_ROLES_TAB_MESSAGE)).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(ROLES_FETCH_TIMEOUT_MS);
      });

      expect(screen.getByRole("alert")).toHaveTextContent(
        ROLES_TAB_ERROR_MESSAGE,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the Hiring badge", () => {
  it.each([
    [{ open: 3, internships: 0 }, "Hiring · 3 roles"],
    [{ open: 3, internships: 2 }, "Hiring · 3 roles · 2 internships"],
    [{ open: 0, internships: 0 }, null],
  ])("reads %o as %s", (hiring, expected) => {
    expect(hiringBadgeText(hiring)).toBe(expected);
  });

  it("shows on the full card's header when there are open roles", () => {
    renderFull({ hiring: { open: 3, internships: 2 } });

    expect(
      screen.getByText("Hiring · 3 roles · 2 internships"),
    ).toBeInTheDocument();
  });

  it("shows nothing when there are no open roles, or no hiring data at all", () => {
    renderFull({ hiring: { open: 0, internships: 0 } });
    expect(screen.queryByText(/^Hiring ·/)).not.toBeInTheDocument();

    cleanup();

    renderFull({ hiring: undefined });
    expect(screen.queryByText(/^Hiring ·/)).not.toBeInTheDocument();
  });

  it("shows on the compact card too", () => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        compact
        headingLevel={2}
        name="Acme"
        sector="Hardware"
        stage="Seed"
        hiring={{ open: 1, internships: 0 }}
      />,
    );

    expect(screen.getByText("Hiring · 1 roles")).toBeInTheDocument();
  });
});

describe("the card's tabs from the keyboard", () => {
  it("are one stop in the tab order", () => {
    renderFull();

    expect(
      screen.getAllByRole("tab").map((tab) => tab.getAttribute("tabindex")),
    ).toEqual(["0", "-1", "-1", "-1"]);
  });

  it("move and select with the arrow keys, wrapping at either end", () => {
    renderFull();
    const company = screen.getByRole("tab", { name: "Company" });
    company.focus();

    fireEvent.keyDown(company, { key: "ArrowRight" });

    const team = screen.getByRole("tab", { name: "Team" });
    expect(team).toHaveFocus();
    expect(team).toHaveAttribute("aria-selected", "true");
    expect(team).toHaveAttribute("tabindex", "0");
    expect(company).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName("Team");

    fireEvent.keyDown(team, { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("tab", { name: "Roles" }), {
      key: "ArrowRight",
    });
    fireEvent.keyDown(screen.getByRole("tab", { name: "Contact" }), {
      key: "ArrowRight",
    });

    expect(company).toHaveFocus();
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName("Company");

    fireEvent.keyDown(company, { key: "ArrowLeft" });

    expect(screen.getByRole("tab", { name: "Contact" })).toHaveFocus();
    expect(screen.getByRole("tabpanel")).toHaveAccessibleName("Contact");
  });

  it("jump to the first and last tab with Home and End", () => {
    renderFull();
    const company = screen.getByRole("tab", { name: "Company" });
    company.focus();

    fireEvent.keyDown(company, { key: "End" });
    expect(screen.getByRole("tab", { name: "Contact" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("tab", { name: "Contact" }), {
      key: "Home",
    });
    expect(company).toHaveFocus();
  });

  it("claim the arrow key, so nothing listening further up reads it as well", () => {
    renderFull();

    // `fireEvent` returns false when a handler called `preventDefault`.
    expect(
      fireEvent.keyDown(screen.getByRole("tab", { name: "Company" }), {
        key: "ArrowRight",
      }),
    ).toBe(false);
  });
});

describe("the compact card", () => {
  it("grows no tabs and no founder strip, whatever it is given", () => {
    render(
      <ProfileCard
        id={SAMPLE_ID}
        compact
        headingLevel={2}
        name="Versive"
        sector="B2B"
        stage="seed"
        founders={versive}
        links={{ linkedin: "https://www.linkedin.com/company/versive" }}
      />,
    );

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("list", { name: "Founders" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Ada Quinn")).not.toBeInTheDocument();
  });
});

describe("initials", () => {
  it.each([
    ["Ada Quinn", "AQ"],
    ["Ada Byron Quinn", "AQ"],
    ["Madonna", "M"],
    ["  ada   quinn  ", "AQ"],
    ["J. R. R. Tolkien", "JT"],
    ["Élodie Ørsted", "ÉØ"],
    ["(Ada) Quinn", "AQ"],
  ])("of %j are %j", (name, initials) => {
    expect(initialsOf(name)).toBe(initials);
  });

  it("never come from an avatar: no photograph is stored or fetched", () => {
    const source = readFileSync(
      path.join(process.cwd(), "lib", "ui", "profile-card.tsx"),
      "utf8",
    );

    expect(source).not.toMatch(/avatar_thumb_url/);
  });
});
