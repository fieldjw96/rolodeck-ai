// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";

import type { EventInput } from "../../db/event-input";
import {
  readEventSourceFixture,
  type EventSourceFixture,
} from "../testing/fixtures";
import {
  CEREBRAL_VALLEY_SOURCE,
  parseCerebralValleyEvents,
} from "./cerebral-valley";
import { cleanEventTitle } from "./event-title";
import {
  canonicalEventUrl,
  collapseEventGroup,
  countDuplicateEvents,
  normalisedEventTitle,
  preferredListing,
  reducedEventTitle,
  resolveEvents,
  titlesAreCompatible,
  titleWithVenueSuffixDropped,
  venueKey,
  type EventIdentityRow,
  type ShownEventListing,
} from "./event-identity";

/**
 * docs/adr/0033's rules, held to the capture that made Jack report them. On 1 December 2026 the
 * Diary showed "How to train LLMs to beat frontier models" three times at 6:00 PM and "Agentics
 * Foundation Meetup" beside "Agentics Foundation San Francisco"; the first two of each pair are
 * in `db/fixtures/cerebral-valley-sf.html`, inside one Source, under two URLs.
 */
let capture: EventSourceFixture;

beforeAll(async () => {
  capture = await readEventSourceFixture("cerebral-valley-sf", "html");
});

/**
 * The capture as rows of `events`, exactly as `persistEvents` would have written them: one row
 * per listing, `externalId` the URL the list stated, in the order the page states them. The ids
 * stand in for the uuids Postgres would have given, zero-padded so that id order and page order
 * are the same — which is what makes a shuffled run's answer comparable to this one's.
 */
function listedRows(): (EventIdentityRow & { readonly input: EventInput })[] {
  const { events } = parseCerebralValleyEvents(capture.text);

  return events.map((event, index) => ({
    id: `cv-${String(index).padStart(2, "0")}`,
    source: CEREBRAL_VALLEY_SOURCE,
    externalId: event.externalId,
    name: event.name,
    startDate: event.startDate,
    startTime: event.startTime ?? null,
    location: event.location ?? null,
    url: event.url,
    input: event,
  }));
}

/** The rows the list stated under `title`, which for the two pairs below is two of them. */
function listedAs(title: string): EventIdentityRow[] {
  return listedRows().filter((row) => row.name === title);
}

const LLM_TITLE = "How to train LLMs to beat frontier models";
const AGENTICS_LUMA = "Agentics Foundation San Francisco";
const AGENTICS_MEETUP = "Agentics Foundation Meetup";

/** The group `ids` fell into, as a sorted array, or `undefined` where they fell into several. */
function groupOf(
  rows: readonly EventIdentityRow[],
  id: string,
): readonly string[] {
  const group = resolveEvents(rows).groups.find((candidate) =>
    candidate.includes(id),
  );

  // Every row is in exactly one group, so this only fails if `id` is not one of `rows`.
  return group!;
}

const row = (
  id: string,
  fields: Partial<Omit<EventIdentityRow, "id">>,
): EventIdentityRow => ({
  id,
  source: fields.source ?? "luma-ai-events-sf",
  externalId: fields.externalId ?? fields.url ?? `${id}@example.com`,
  name: fields.name ?? "An Event",
  startDate: fields.startDate ?? "2026-12-01",
  startTime: fields.startTime ?? null,
  location: fields.location ?? null,
  url: fields.url ?? `https://example.com/${id}`,
});

const listing = (
  id: string,
  fields: Partial<Omit<ShownEventListing, "id">>,
): ShownEventListing => ({
  ...row(id, fields),
  endDate: fields.endDate ?? null,
  attendances: fields.attendances ?? 0,
});

describe("an Event's URL reduced to the page it names", () => {
  it("drops the query string, the fragment, a trailing slash and a www., and folds the host", () => {
    const canonical = "https://meetup.com/foo/events/317300969";

    expect(
      canonicalEventUrl(
        "https://www.meetup.com/foo/events/317300969?utm_source=cerebralvalley&utm_medium=referral",
      ),
    ).toBe(canonical);
    expect(canonicalEventUrl("https://meetup.com/foo/events/317300969/")).toBe(
      canonical,
    );
    expect(canonicalEventUrl("https://MEETUP.com/foo/events/317300969")).toBe(
      canonical,
    );
    expect(
      canonicalEventUrl("  https://meetup.com/foo/events/317300969#rsvp  "),
    ).toBe(canonical);
  });

  it("keeps the scheme and the path's own case, which are not interchangeable", () => {
    expect(canonicalEventUrl("http://luma.com/skwlv4im")).toBe(
      "http://luma.com/skwlv4im",
    );
    expect(canonicalEventUrl("https://luma.com/skwlv4im")).toBe(
      "https://luma.com/skwlv4im",
    );
    expect(canonicalEventUrl("https://luma.com/SkwLv4im")).toBe(
      "https://luma.com/SkwLv4im",
    );
  });

  it("answers null for anything that is not an http URL", () => {
    // Techmeme's own identifier for an Event: an iCalendar `UID`, not a page.
    expect(
      canonicalEventUrl("20261201T170000-sprocket@techmeme.com"),
    ).toBeNull();
    expect(canonicalEventUrl("javascript:alert(1)")).toBeNull();
    expect(canonicalEventUrl("mailto:events@example.com")).toBeNull();
    expect(canonicalEventUrl("   ")).toBeNull();
  });
});

describe("a title reduced to what identity depends on", () => {
  it("drops a trailing Bay Area place and a trailing word for a gathering", () => {
    expect(reducedEventTitle(AGENTICS_LUMA)).toBe("agentics foundation");
    expect(reducedEventTitle(AGENTICS_MEETUP)).toBe("agentics foundation");
    expect(reducedEventTitle("Agentics Foundation SF")).toBe(
      "agentics foundation",
    );
    expect(reducedEventTitle("Inference Night: Palo Alto")).toBe(
      "inference night",
    );
    expect(reducedEventTitle("Founders Happy Hour")).toBe("founders");
  });

  it("drops from the end only, so a leading place or kind stays", () => {
    expect(reducedEventTitle("SF Tech Week")).toBe("sf tech week");
    expect(reducedEventTitle("Panel: the state of inference")).toBe(
      "panel the state of inference",
    );
  });

  it("never reduces a title to nothing", () => {
    expect(reducedEventTitle("Mixer")).toBe("mixer");
    expect(reducedEventTitle("San Francisco")).toBe("san francisco");
  });

  it("normalises before it compares, and leaves the words alone", () => {
    expect(normalisedEventTitle("  How to train LLMs — part 2!  ")).toBe(
      "how to train llms part 2",
    );
    expect(normalisedEventTitle(LLM_TITLE)).toBe(
      "how to train llms to beat frontier models",
    );
  });

  it("reads a reduced form that is equal or a prefix as compatible", () => {
    expect(titlesAreCompatible(AGENTICS_LUMA, AGENTICS_MEETUP)).toBe(true);
    expect(titlesAreCompatible(LLM_TITLE, LLM_TITLE.toUpperCase())).toBe(true);
    // The prefix half, and what it costs: "Agentics Meetup" reduces to "agentics", which is a
    // prefix of "agentics foundation". The same cost `namesAreCompatible` accepts for a company
    // name, and acceptable for the same reason — two titles only meet this test when their
    // Sources already agree about the minute and the venue.
    expect(titlesAreCompatible("Agentics Foundation", "Agentics Meetup")).toBe(
      true,
    );
    expect(titlesAreCompatible(LLM_TITLE, "Anthropic Dev Day")).toBe(false);
    expect(titlesAreCompatible("Agentics Foundation", "Series A Panel")).toBe(
      false,
    );
    expect(titlesAreCompatible("", "Agentics Foundation")).toBe(false);
  });
});

describe("a title with a trailing venue mention dropped", () => {
  const LANGCHAIN_SUFFIXED =
    "LangChain Presents: Engineering Persistent Agents at the Exploratorium";
  const LANGCHAIN_BARE = "LangChain Presents: Engineering Persistent Agents";
  const EXPLORATORIUM_ADDRESS = "Exploratorium, Pier 15, San Francisco, CA";

  it("drops 'at the <venue>' when <venue> is this Listing's own venue name", () => {
    expect(
      titleWithVenueSuffixDropped(LANGCHAIN_SUFFIXED, EXPLORATORIUM_ADDRESS),
    ).toBe(LANGCHAIN_BARE);
    expect(
      titleWithVenueSuffixDropped(
        "LangChain Presents: Engineering Persistent Agents at the Exploratorium",
        "Exploratorium",
      ),
    ).toBe(LANGCHAIN_BARE);
  });

  it("drops '@ <venue>', ' - <venue>' and ' | <venue>' the same way", () => {
    expect(
      titleWithVenueSuffixDropped(
        "Founders Dinner @ Exploratorium",
        "Exploratorium",
      ),
    ).toBe("Founders Dinner");
    expect(
      titleWithVenueSuffixDropped(
        "Founders Dinner - Exploratorium",
        EXPLORATORIUM_ADDRESS,
      ),
    ).toBe("Founders Dinner");
    expect(
      titleWithVenueSuffixDropped(
        "Founders Dinner | Exploratorium",
        EXPLORATORIUM_ADDRESS,
      ),
    ).toBe("Founders Dinner");
  });

  it("leaves an arbitrary trailing 'at Somewhere' alone when it is not this Listing's venue", () => {
    expect(
      titleWithVenueSuffixDropped(
        "Founders Dinner at Somewhere",
        EXPLORATORIUM_ADDRESS,
      ),
    ).toBe("Founders Dinner at Somewhere");
  });

  it("leaves the title alone where the Listing states no location at all", () => {
    expect(titleWithVenueSuffixDropped(LANGCHAIN_SUFFIXED, null)).toBe(
      LANGCHAIN_SUFFIXED,
    );
  });
});

describe("a venue as the rules compare it", () => {
  it("trims, folds and collapses whitespace, and keeps null as null", () => {
    expect(venueKey("  San Francisco,   CA ")).toBe("san francisco, ca");
    expect(venueKey("SAN FRANCISCO, CA")).toBe("san francisco, ca");
    expect(venueKey(null)).toBeNull();
    expect(venueKey("   ")).toBeNull();
  });
});

describe("the Events Cerebral Valley listed twice, as captured", () => {
  it("joins the two listings of the 6:00 PM LLM workshop", () => {
    const rows = listedAs(LLM_TITLE);

    // One title, two URLs — a Luma page and an AWS one — and the same start and venue.
    expect(rows).toHaveLength(2);
    expect(rows.map((candidate) => candidate.url).sort()).toEqual([
      "https://builder.aws.com/connect/event/f75e5fdf-9e5a-3c10-9057-2592e9919a60",
      "https://luma.com/skwlv4im",
    ]);
    expect(new Set(rows.map((candidate) => candidate.startTime))).toEqual(
      new Set(["18:00"]),
    );

    expect(resolveEvents(rows).groups).toEqual([
      [rows[0]!.id, rows[1]!.id].sort(),
    ]);
    expect(resolveEvents(rows).joins).toEqual([
      { rule: "title+start+venue", ids: [rows[0]!.id, rows[1]!.id].sort() },
    ]);
  });

  it("still leaves one Event when a Luma calendar lists the same page", () => {
    const rows = listedAs(LLM_TITLE);
    const cross = row("luma-1", {
      source: "luma-bond-ai-sf",
      // What `parseLumaCalendar` stores: the JSON-LD `@id`, which is the Event's own page.
      externalId: "https://luma.com/skwlv4im",
      name: LLM_TITLE,
      startDate: "2026-12-01",
      startTime: "18:00",
      location: "San Francisco, CA",
      url: "https://luma.com/skwlv4im",
    });

    // The triple Jack saw at 6:00 PM, as one Event.
    expect(groupOf([...rows, cross], "luma-1")).toHaveLength(3);
  });

  it("joins the Agentics Foundation pair, which share no URL and no exact title", () => {
    const luma = listedAs(AGENTICS_LUMA);
    const meetup = listedAs(AGENTICS_MEETUP);

    expect(luma).toHaveLength(1);
    expect(meetup).toHaveLength(1);
    expect(canonicalEventUrl(luma[0]!.url)).not.toBe(
      canonicalEventUrl(meetup[0]!.url),
    );
    expect(luma[0]!.startTime).toBe(meetup[0]!.startTime);
    expect(luma[0]!.location).toBe(meetup[0]!.location);

    expect(groupOf([...luma, ...meetup], luma[0]!.id)).toEqual(
      [luma[0]!.id, meetup[0]!.id].sort(),
    );
  });

  it("collapses the whole capture to the Events it holds", () => {
    const rows = listedRows();
    const { groups } = resolveEvents(rows);

    expect(rows).toHaveLength(20);
    expect(groups).toHaveLength(18);
    expect(countDuplicateEvents(rows)).toEqual({ groups: 2, rows: 2 });
  });

  it("decides the capture the same way whatever order the rows arrive in", () => {
    const rows = listedRows();
    const expected = JSON.stringify(resolveEvents(rows));

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const shuffled = [...rows];

      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }

      expect(JSON.stringify(resolveEvents(shuffled))).toBe(expected);
    }
  });
});

describe("two Sources listing one Event", () => {
  it("joins two Luma calendars that share only the Event's own page", () => {
    const rows = [
      row("a", {
        source: "luma-bond-ai-sf",
        externalId: "https://luma.com/cross-listed",
        url: "https://luma.com/cross-listed",
        name: "Frontier Tower Open House",
        startDate: "2026-12-04",
        startTime: "17:30",
        location: "995 Market Street, San Francisco",
      }),
      row("b", {
        source: "luma-frontier-tower-sf",
        externalId: "https://luma.com/cross-listed",
        url: "https://luma.com/cross-listed?utm_source=calendar",
        // The other calendar states the same evening under its own title and no venue, so
        // nothing but the page joins these two.
        name: "Open House at the Tower",
        startDate: "2026-12-04",
        startTime: "17:30",
        location: null,
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
    expect(resolveEvents(rows).joins).toEqual([
      { rule: "url", ids: ["a", "b"] },
    ]);
  });

  it("joins two Sources that share a non-URL identifier, and never one to a URL", () => {
    const uid = "20261204T173000Z-sprocket@techmeme.com";
    const rows = [
      row("a", { source: "techmeme-events", externalId: uid, name: "Alpha" }),
      row("b", { source: "luma-ai-events-sf", externalId: uid, name: "Beta" }),
      row("c", {
        source: "cerebral-valley-sf",
        externalId: `https://example.com/${uid}`,
        url: `https://example.com/${uid}`,
        name: "Gamma",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"], ["c"]]);
    expect(resolveEvents(rows).joins).toEqual([
      { rule: "external-id", ids: ["a", "b"] },
    ]);
  });
});

describe("a URL that names a website rather than an Event", () => {
  /**
   * Techmeme's conference feed states `URL:https://www.techmeme.com/` on every one of its
   * `VEVENT`s — 148 of them in `db/fixtures/techmeme-events.ics` — and identifies each Event by
   * its iCalendar `UID`. Reading that link as a claim about which Event this is would make the
   * whole feed one Event, which is the opposite of this file's job.
   */
  const techmeme = (index: number, name: string, startDate: string) =>
    row(`tm-${index}`, {
      source: "techmeme-events",
      externalId: `2026120${index}T170000Z-${index}@techmeme.com`,
      name,
      startDate,
      url: "https://www.techmeme.com/",
    });

  it("leaves a Source's Events apart when all of them link its front page", () => {
    const rows = [
      techmeme(1, "Sprocket Summit", "2026-12-01"),
      techmeme(2, "Quiet Co Demo Day", "2026-12-02"),
      techmeme(3, "Acme Robotics Launch", "2026-12-03"),
    ];

    expect(resolveEvents(rows).groups).toEqual([["tm-1"], ["tm-2"], ["tm-3"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("leaves them apart even on one day, where only the title could join them", () => {
    const rows = [
      techmeme(1, "Sprocket Summit", "2026-12-01"),
      techmeme(2, "Quiet Co Demo Day", "2026-12-01"),
    ];

    expect(resolveEvents(rows).groups).toEqual([["tm-1"], ["tm-2"]]);
  });

  it("refuses a page one Source states for two of its own Listings, path or no path", () => {
    // An `.ics` feed stating one index URL with a path on every Event: `namesOneEvent` passes it
    // and `nonIdentifyingKeysOf` refuses it.
    const rows = [
      row("a", {
        source: "a-feed",
        externalId: "uid-a@example.com",
        name: "Sprocket Summit",
        url: "https://example.com/events",
      }),
      row("b", {
        source: "a-feed",
        externalId: "uid-b@example.com",
        name: "Quiet Co Demo Day",
        url: "https://example.com/events/",
      }),
      // Another Source's Listing of that same index page is refused with them: the page names
      // no Event for anybody.
      row("c", {
        source: "another-feed",
        externalId: "uid-c@example.com",
        name: "Acme Robotics Launch",
        url: "https://example.com/events?from=feed",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"], ["c"]]);
  });

  it("refuses an identifier one Source states for two of its own Listings", () => {
    // A feed whose JSON-LD `@id` is its own listing page rather than the Event's: the `url`s
    // differ, so a guard reading only `url` would see nothing wrong and join the whole feed.
    const rows = [
      row("a", {
        source: "a-feed",
        externalId: "https://example.com/calendar/ai-sf",
        name: "Sprocket Summit",
        url: "https://example.com/events/sprocket",
      }),
      row("b", {
        source: "a-feed",
        externalId: "https://example.com/calendar/ai-sf?page=2",
        name: "Quiet Co Demo Day",
        url: "https://example.com/events/quiet-co",
      }),
      // And a non-URL identifier it repeats, which the unique index permits because it folds
      // neither case nor the space around it, where this key folds both.
      row("c", {
        source: "b-feed",
        externalId: "Recurring@example.com",
        name: "Acme Robotics Launch",
        url: "https://example.com/events/acme",
      }),
      row("d", {
        source: "b-feed",
        externalId: "  recurring@example.com  ",
        name: "Inference Night",
        url: "https://example.com/events/inference-night",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"], ["c"], ["d"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("keeps an identifier a row states twice itself, as url and as externalId", () => {
    // One row stating one page in both fields has stated it once, so the repeat test does not
    // fire and the page still joins the Source that lists it alongside.
    const rows = [
      row("a", {
        source: "luma-bond-ai-sf",
        externalId: "https://luma.com/skwlv4im",
        url: "https://luma.com/skwlv4im",
        name: "Sprocket Summit",
      }),
      row("b", {
        source: "cerebral-valley-sf",
        externalId: "https://luma.com/skwlv4im/",
        url: "https://luma.com/skwlv4im?utm_source=cerebralvalley",
        name: "Quiet Co Demo Day",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
    expect(resolveEvents(rows).joins).toEqual([
      { rule: "url", ids: ["a", "b"] },
    ]);
  });

  it("still joins a page two Sources each state once", () => {
    const rows = [
      row("a", {
        source: "luma-bond-ai-sf",
        externalId: "https://luma.com/skwlv4im",
        url: "https://luma.com/skwlv4im",
        name: "Sprocket Summit",
      }),
      row("b", {
        source: "cerebral-valley-sf",
        externalId: "https://luma.com/skwlv4im",
        url: "https://luma.com/skwlv4im?utm_source=cerebralvalley",
        name: "Sprocket Summit, SF",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
  });
});

describe("a null venue joining a stated one", () => {
  it("joins same-title Listings sharing a start when one states a venue and the other none", () => {
    const rows = [
      row("a", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: null,
        url: "https://example.com/two",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
    expect(resolveEvents(rows).joins).toEqual([
      { rule: "title+start+venue", ids: ["a", "b"] },
    ]);
  });

  it("still requires the titles to agree, so the start and a null venue alone do not join", () => {
    const rows = [
      row("a", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Series A Fundraising Workshop",
        startDate: "2026-12-01",
        location: null,
        url: "https://example.com/two",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("still requires the same start, so a stated venue and a null one on different days apart", () => {
    const rows = [
      row("a", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Sprocket Summit",
        startDate: "2026-12-02",
        location: null,
        url: "https://example.com/two",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"]]);
  });

  it("never bridges two different, stated venues through a shared null one", () => {
    // "a" and "c" both state a venue, and the two venues differ — rule 3 refuses to join them on
    // the strength of the start and the title alone, and that has to hold even though "b" states
    // no venue and is title-compatible with both.
    const rows = [
      row("a", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: null,
        url: "https://example.com/two",
      }),
      row("c", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: "Oakland, CA",
        url: "https://example.com/three",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"], ["c"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("still joins a null Listing to the one venue every title-compatible Listing shares", () => {
    // "a" and "c" state the same venue and are already one Event by rule 2, so "b" joining either
    // of them is unambiguous: there is only one Event here, not two.
    const rows = [
      row("a", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: null,
        url: "https://example.com/two",
      }),
      row("c", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        location: "San Francisco, CA",
        url: "https://example.com/three",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b", "c"]]);
  });
});

describe("a date-only Listing joining a timed one", () => {
  const LANGCHAIN_TITLE = "LangChain Presents: Engineering Persistent Agents";
  const LANGCHAIN_WITH_VENUE_SUFFIX = `${LANGCHAIN_TITLE} at the Exploratorium`;

  const langchainTimed = (id: string) =>
    row(id, {
      name: LANGCHAIN_TITLE,
      startDate: "2026-12-08",
      startTime: "18:00",
      location: "Exploratorium",
      url: `https://luma.com/${id}`,
    });

  const langchainDateOnly = (id: string, location: string) =>
    row(id, {
      name: LANGCHAIN_WITH_VENUE_SUFFIX,
      startDate: "2026-12-08",
      startTime: null,
      location,
      url: `https://example.com/${id}`,
    });

  it("joins the LangChain pair: a 6:00 PM Listing and a date-only one at the same venue", () => {
    const rows = [
      langchainTimed("a"),
      langchainDateOnly("b", "Exploratorium, Pier 15, San Francisco, CA"),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
    expect(resolveEvents(rows).joins).toEqual([
      { rule: "title+start+venue", ids: ["a", "b"] },
    ]);
  });

  it("stays two where the date-only Listing states a different venue", () => {
    const rows = [
      langchainTimed("a"),
      langchainDateOnly(
        "b",
        "Moscone Center, 747 Howard St, San Francisco, CA",
      ),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("joins neither of a 6:00 PM and an 8:00 PM Listing sharing a title and a venue", () => {
    const sixPm = langchainTimed("a");
    const eightPm = row("c", {
      name: LANGCHAIN_TITLE,
      startDate: "2026-12-08",
      startTime: "20:00",
      location: "Exploratorium",
      url: "https://luma.com/c",
    });
    const dateOnly = langchainDateOnly(
      "b",
      "Exploratorium, Pier 15, San Francisco, CA",
    );

    const rows = [sixPm, dateOnly, eightPm];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"], ["c"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("leaves two differently-timed Listings apart on their own, with no date-only Listing", () => {
    const rows = [
      langchainTimed("a"),
      row("c", {
        name: LANGCHAIN_TITLE,
        startDate: "2026-12-08",
        startTime: "20:00",
        location: "Exploratorium",
        url: "https://luma.com/c",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["c"]]);
  });

  it("stays two where the date-only Listing's title is not compatible", () => {
    const rows = [
      langchainTimed("a"),
      row("b", {
        name: "Series A Fundraising Workshop",
        startDate: "2026-12-08",
        startTime: null,
        location: "Exploratorium, Pier 15, San Francisco, CA",
        url: "https://example.com/b",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("still joins two date-only Listings stating the same venue, as rule 2 already did", () => {
    const rows = [
      langchainDateOnly("a", "Exploratorium, Pier 15, San Francisco, CA"),
      langchainDateOnly("b", "Exploratorium, Pier 15, San Francisco, CA"),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
    expect(resolveEvents(rows).joins).toEqual([
      { rule: "title+start+venue", ids: ["a", "b"] },
    ]);
  });

  it("decides the ambiguous case the same way whatever order the rows arrive in", () => {
    const sixPm = langchainTimed("a");
    const dateOnly = langchainDateOnly(
      "b",
      "Exploratorium, Pier 15, San Francisco, CA",
    );
    const eightPm = row("c", {
      name: LANGCHAIN_TITLE,
      startDate: "2026-12-08",
      startTime: "20:00",
      location: "Exploratorium",
      url: "https://luma.com/c",
    });
    const rows = [sixPm, dateOnly, eightPm];
    const expected = JSON.stringify(resolveEvents(rows));

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const shuffled = [...rows];

      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }

      expect(JSON.stringify(resolveEvents(shuffled))).toBe(expected);
    }
  });
});

describe("what the rules refuse to join", () => {
  it("leaves two Events at one minute in one city apart when their titles disagree", () => {
    const rows = [
      row("a", {
        name: "Agentics Foundation Meetup",
        startDate: "2026-12-01",
        startTime: "17:30",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Series A Fundraising Workshop",
        startDate: "2026-12-01",
        startTime: "17:30",
        location: "San Francisco, CA",
        url: "https://luma.com/two",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"]]);
    expect(resolveEvents(rows).joins).toEqual([]);
  });

  it("leaves a stated start time and a missing one apart where the titles disagree", () => {
    const rows = [
      row("a", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        startTime: "17:30",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Series A Fundraising Workshop",
        startDate: "2026-12-01",
        startTime: null,
        location: "San Francisco, CA",
        url: "https://example.com/two",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a"], ["b"]]);
  });

  it("no longer leaves a stated start time and a missing one apart where the title and venue agree", () => {
    // Before Ticket #482, `startKey` alone kept these two bucketed apart. The date-only-joins-
    // timed pass in `resolveEvents` now bridges them: same title, same venue, same calendar date.
    const rows = [
      row("a", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        startTime: "17:30",
        location: "San Francisco, CA",
        url: "https://luma.com/one",
      }),
      row("b", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        startTime: null,
        location: "San Francisco, CA",
        url: "https://example.com/two",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
  });

  it("joins two rows that both state no venue and the same day, titles agreeing", () => {
    const rows = [
      row("a", { name: "Sprocket Summit", startDate: "2026-12-01" }),
      row("b", {
        name: "Sprocket Summit",
        startDate: "2026-12-01",
        url: "https://example.com/elsewhere",
      }),
    ];

    expect(resolveEvents(rows).groups).toEqual([["a", "b"]]);
  });

  it("counts a row nothing joined as an Event of one", () => {
    expect(resolveEvents([row("a", {})]).groups).toEqual([["a"]]);
    expect(resolveEvents([]).groups).toEqual([]);
    expect(countDuplicateEvents([row("a", {})])).toEqual({
      groups: 0,
      rows: 0,
    });
  });
});

describe("the Listing a group is shown as", () => {
  it("prefers a luma.com page, then the most Attendances, then the lowest id", () => {
    const luma = listing("z", { url: "https://luma.com/skwlv4im" });
    const aws = listing("a", {
      url: "https://builder.aws.com/connect/event/f75e5fdf",
      attendances: 3,
    });

    expect(preferredListing([aws, luma]).id).toBe("z");
    expect(preferredListing([luma, aws]).id).toBe("z");

    const popular = listing("y", {
      url: "https://example.com/y",
      attendances: 2,
    });
    const quiet = listing("b", { url: "https://example.com/b" });

    expect(preferredListing([quiet, popular]).id).toBe("y");
    expect(
      preferredListing([
        listing("b", { url: "https://example.com/b" }),
        listing("a", { url: "https://example.com/a" }),
      ]).id,
    ).toBe("a");
  });

  it("fills a blank field from a sibling Listing and never overwrites a stated one", () => {
    const chosen = listing("z", {
      url: "https://luma.com/skwlv4im",
      name: "How to train LLMs to beat frontier models",
      startTime: "18:00",
      endDate: null,
      location: null,
    });
    const sibling = listing("a", {
      url: "https://builder.aws.com/connect/event/f75e5fdf",
      name: "LLM workshop",
      startTime: "19:00",
      endDate: "2026-12-02",
      location: "San Francisco, CA",
    });

    expect(collapseEventGroup([chosen, sibling])).toMatchObject({
      id: "z",
      name: "How to train LLMs to beat frontier models",
      url: "https://luma.com/skwlv4im",
      // Stated, so the sibling's 19:00 does not reach it.
      startTime: "18:00",
      // Blank on the chosen Listing, stated on the sibling.
      endDate: "2026-12-02",
      location: "San Francisco, CA",
    });
  });

  it("fills from the next Listing in preference order", () => {
    const chosen = listing("z", { url: "https://luma.com/one" });
    const second = listing("m", {
      url: "https://example.com/m",
      attendances: 4,
      location: "Menlo Park, CA",
    });
    const third = listing("a", {
      url: "https://example.com/a",
      location: "Oakland, CA",
    });

    expect(collapseEventGroup([third, chosen, second]).location).toBe(
      "Menlo Park, CA",
    );
  });

  it("hands a group of one straight back", () => {
    const only = listing("a", { location: null });
    expect(collapseEventGroup([only])).toBe(only);
  });
});

describe("Ticket #491: stripping trailing dates from stored titles", () => {
  it("joins two Listings where one has a leaked trailing date and both have clean title + start + venue", () => {
    // Before backfill: Meta Event Listing has a leaked date in the title
    const metaWithLeakedDate = row("meta-luma", {
      source: "luma-ai-events-sf",
      externalId: "https://luma.com/meta-ai-infrastructure",
      name: "A Priority Queue Became the Backbone of Meta's AI Infrastructure, Mon, Dec 7, 2026, 7:00 PM",
      startDate: "2026-12-07",
      startTime: "19:00",
      location: "San Francisco, CA",
      url: "https://luma.com/meta-ai-infrastructure",
    });

    // Another Source lists the same Event without the leaked date
    const metaClean = row("meta-another", {
      source: "cerebral-valley-sf",
      externalId: "https://example.com/meta-ai-infrastructure",
      name: "A Priority Queue Became the Backbone of Meta's AI Infrastructure",
      startDate: "2026-12-07",
      startTime: "19:00",
      location: "San Francisco, CA",
      url: "https://example.com/meta-ai-infrastructure",
    });

    // Both before and after stripping: they should be in the same group because
    // normalisedEventTitle drops punctuation and collapses whitespace, so
    // "Mon, Dec 7, 2026, 7:00 PM" normalises to "mon dec 7 2026 7 00 pm"
    // which is different from the clean title's normalisation. After stripping,
    // both have identical normalised titles and both have matching start and venue,
    // so they group together.
    expect(resolveEvents([metaWithLeakedDate, metaClean]).groups).toEqual([
      ["meta-another", "meta-luma"],
    ]);

    expect(resolveEvents([metaWithLeakedDate, metaClean]).joins).toEqual([
      { rule: "title+start+venue", ids: ["meta-another", "meta-luma"] },
    ]);
  });
});

describe("Ticket #494: a cleaned Venue Placeholder title still groups with a clean copy", () => {
  it("joins a cleaned Frontier Tower placeholder title to a clean copy of the same Event from another Source, at the same start and venue", () => {
    // Before this Ticket: `cleanEventTitle` did not exist, and the stored name was the
    // Source's own "Venue Placeholder – Spaceship (Jan 9) – …" wording. `sanitizeEventInput`
    // and the backfill both apply `cleanEventTitle` before a row's `name` is ever stored, so
    // this builds the row the way either of those would have left it, rather than the raw
    // Source text no `events` row carries once this Ticket's ingest change and backfill have
    // both run.
    const frontierTower = row("frontier-luma", {
      source: "luma-frontier-tower-sf",
      externalId: "https://luma.com/frontier-pitch-day",
      name: cleanEventTitle(
        "Venue Placeholder – Spaceship (Jan 9) – Lifespan.io Longevity Biotech Pitch Day - Members Only - Members Only",
      ),
      startDate: "2026-01-09",
      startTime: "18:00",
      location: "Spaceship, San Francisco, CA",
      url: "https://luma.com/frontier-pitch-day",
    });

    const anotherSource = row("other-source", {
      source: "cerebral-valley-sf",
      externalId: "https://example.com/lifespan-pitch-day",
      name: "Lifespan.io Longevity Biotech Pitch Day",
      startDate: "2026-01-09",
      startTime: "18:00",
      location: "Spaceship, San Francisco, CA",
      url: "https://example.com/lifespan-pitch-day",
    });

    expect(
      resolveEvents([frontierTower, anotherSource]).groups,
    ).toEqual([["frontier-luma", "other-source"]]);

    expect(resolveEvents([frontierTower, anotherSource]).joins).toEqual([
      { rule: "title+start+venue", ids: ["frontier-luma", "other-source"] },
    ]);
  });
});
