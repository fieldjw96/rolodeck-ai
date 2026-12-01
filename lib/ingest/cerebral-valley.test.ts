// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";

import { eventInputSchema } from "../../db/event-input";
import { sourceSchema } from "../../db/ingest";
import {
  isBayArea,
  isOnlineEventLocation,
  ONLINE_EVENT_LOCATION,
} from "../location/bay-area";
import {
  readEventSourceFixture,
  type EventSourceFixture,
} from "../testing/fixtures";
import {
  CEREBRAL_VALLEY_LOCALITY_FIELD,
  CEREBRAL_VALLEY_SF_URL,
  CEREBRAL_VALLEY_SOURCE,
  pacificDateAndTime,
  parseCerebralValleyEvents,
} from "./cerebral-valley";

/**
 * `db/fixtures/cerebral-valley-sf.html` was captured with `curl` from the URL its `.meta.json`
 * sibling records, and is committed byte-for-byte. The site's `robots.txt` allows that path —
 * see the header of `cerebral-valley.ts`.
 *
 * As captured on 2026-11-30 the list held 20 Events covering about the next 30 hours: 15 on
 * luma.com, 2 on builder.aws.com, 2 on meetup.com and 1 on eventbrite.com. Every one of them is
 * in San Francisco or San Mateo, and every one starts in the small hours UTC — which is the
 * evening before in the room, and so the case the conversion exists for.
 */
let capture: EventSourceFixture;

beforeAll(async () => {
  capture = await readEventSourceFixture("cerebral-valley-sf", "html");
});

const parsed = () => parseCerebralValleyEvents(capture.text);

/**
 * A minimal list page, for the shapes the real capture does not hold: an Event somewhere else,
 * an online Event, a `Place` with nothing readable in it. Everything the real page does hold is
 * asserted against the real page.
 */
function listPage(items: readonly unknown[]): string {
  const list = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      item,
    })),
  };

  return [
    "<html><head>",
    '<script type="application/ld+json">',
    JSON.stringify({ "@type": "CollectionPage", name: "SF events" }),
    "</script>",
    '<script type="application/ld+json">',
    JSON.stringify(list),
    "</script>",
    "</head><body></body></html>",
  ].join("\n");
}

const anEvent = (overrides: Record<string, unknown> = {}): unknown => ({
  "@type": "Event",
  name: "A Bay Area AI thing",
  url: "https://luma.com/abc123",
  startDate: "2026-12-01T02:00:00.000Z",
  endDate: "2026-12-01T05:00:00.000Z",
  location: {
    "@type": "Place",
    name: "San Francisco, CA",
    address: {
      "@type": "PostalAddress",
      addressLocality: "San Francisco",
      addressRegion: "CA",
    },
  },
  ...overrides,
});

describe("CEREBRAL_VALLEY_SOURCE", () => {
  it("is a Source slug persistEvents will accept", () => {
    expect(sourceSchema.safeParse(CEREBRAL_VALLEY_SOURCE).success).toBe(true);
    expect(CEREBRAL_VALLEY_SOURCE).toBe("cerebral-valley-sf");
  });

  it("names the one city page, and not the index or an API path", () => {
    const { origin, pathname } = new URL(CEREBRAL_VALLEY_SF_URL);

    expect(origin).toBe("https://cerebralvalley.ai");
    expect(pathname).toBe("/events/san-francisco");
  });

  it("is the URL the committed capture was taken from", () => {
    expect(capture.capture.sourceUrl).toBe(CEREBRAL_VALLEY_SF_URL);
  });
});

describe("pacificDateAndTime", () => {
  it("reads an 02:00Z start as the previous evening in the Bay Area", () => {
    // The case the whole conversion exists for: the list states UTC, and slicing the string
    // would file a Monday-evening drinks on Tuesday at 02:00.
    expect(pacificDateAndTime("2026-12-01T02:00:00.000Z")).toEqual({
      date: "2026-11-30",
      time: "18:00",
    });
  });

  it("reads a midnight Pacific instant as 00:00 and not 24:00", () => {
    expect(pacificDateAndTime("2026-12-01T08:00:00.000Z")).toEqual({
      date: "2026-12-01",
      time: "00:00",
    });
  });

  it("reads a daytime instant on the same Pacific day", () => {
    expect(pacificDateAndTime("2026-12-01T20:30:00.000Z")).toEqual({
      date: "2026-12-01",
      time: "12:30",
    });
  });

  it("follows daylight saving rather than a fixed offset", () => {
    // 20:00Z is 13:00 in July and 12:00 in December. A hard-coded -08:00 would get one wrong.
    expect(pacificDateAndTime("2026-07-01T20:00:00.000Z")?.time).toBe("13:00");
    expect(pacificDateAndTime("2026-12-01T20:00:00.000Z")?.time).toBe("12:00");
  });

  it("answers undefined for a timestamp that is not an instant", () => {
    expect(pacificDateAndTime("not a date")).toBeUndefined();
  });
});

describe("parseCerebralValleyEvents, against the committed capture", () => {
  it("keeps every one of the 20 Events the list held, and rejects none", () => {
    const { events, rejections } = parsed();

    expect(events.length).toBe(20);
    expect(rejections).toEqual([]);
  });

  it("produces Events the Diary's own boundary accepts", () => {
    for (const event of parsed().events) {
      expect(eventInputSchema.safeParse(event).success).toBe(true);
    }
  });

  it("states no attendee from the list alone", () => {
    // The list names no organizer at all. Attendance comes from each luma.com Event's own page;
    // see `lib/ingest/luma-event-hosts.ts`.
    for (const event of parsed().events) {
      expect(event.attendees).toEqual([]);
    }
  });

  it("gives every Event its own page as its externalId, so a rerun updates", () => {
    const { events } = parsed();
    const ids = events.map((event) => event.externalId);

    expect(new Set(ids).size).toBe(ids.length);
    for (const event of events) {
      expect(event.externalId).toBe(event.url);
    }
  });

  it("converts the list's UTC starts into Bay Area days and clocks", () => {
    const { events } = parsed();

    // Every start in the capture is between 01:00Z and 05:00Z, which is the previous afternoon
    // or evening in the Bay Area. Not one of them should read as the small hours.
    for (const event of events) {
      expect(event.startTime).toMatch(/^(1[0-9]|2[0-3]):[0-5]\d$/);
    }

    const first = events[0]!;
    expect(first.name).toBe("Humanoid Happy Hour");
    // Stated `2026-12-01T01:00:00.000Z`.
    expect(first.startDate).toBe("2026-11-30");
    expect(first.startTime).toBe("17:00");
  });

  it("keeps an endDate on or after the startDate it converted", () => {
    for (const event of parsed().events) {
      if (event.endDate !== undefined) {
        expect(event.endDate >= event.startDate).toBe(true);
      }
    }
  });

  it("reads the Place the way the Luma calendars read theirs", () => {
    const { events } = parsed();

    // The list obfuscates the venue exactly as Luma does — "San Francisco, CA" with a matching
    // `addressLocality` — so the locality is already in the name and is not appended twice.
    expect(events[0]!.location).toBe("San Francisco, CA");
    expect(events.some((event) => event.location === "San Mateo, CA")).toBe(
      true,
    );
  });

  it("gives every Event a Bay Area location", () => {
    for (const event of parsed().events) {
      const location = event.location!;
      expect(isBayArea(location) || isOnlineEventLocation(location)).toBe(true);
    }
  });

  it("lists Events on hosts other than luma.com, which is why the cap matters", () => {
    const hosts = parsed().events.map((event) => new URL(event.url).host);

    expect(hosts.filter((host) => host === "luma.com").length).toBe(15);
    expect(new Set(hosts)).toEqual(
      new Set([
        "luma.com",
        "builder.aws.com",
        "www.eventbrite.com",
        "www.meetup.com",
      ]),
    );
  });
});

describe("parseCerebralValleyEvents, on shapes the capture does not hold", () => {
  it("rejects an Event outside the Bay Area, naming the locality field", () => {
    const html = listPage([
      anEvent(),
      anEvent({
        name: "A Los Angeles thing",
        url: "https://luma.com/la",
        location: {
          "@type": "Place",
          name: "Los Angeles, CA",
          address: { "@type": "PostalAddress", addressLocality: "Los Angeles" },
        },
      }),
    ]);

    const { events, rejections } = parseCerebralValleyEvents(html);

    expect(events.map((event) => event.name)).toEqual(["A Bay Area AI thing"]);
    expect(rejections).toHaveLength(1);
    expect(rejections[0]!.field).toBe(CEREBRAL_VALLEY_LOCALITY_FIELD);
    expect(CEREBRAL_VALLEY_LOCALITY_FIELD).toBe(
      "location.address.addressLocality",
    );
  });

  it("keeps an online Event, as the Luma calendars do", () => {
    const html = listPage([
      anEvent({
        name: "A webinar",
        url: "https://luma.com/online",
        location: { "@type": "VirtualLocation", name: "Zoom" },
      }),
    ]);

    const { events, rejections } = parseCerebralValleyEvents(html);

    expect(rejections).toEqual([]);
    expect(events).toHaveLength(1);
    expect(events[0]!.location).toBe(ONLINE_EVENT_LOCATION);
  });

  it("rejects an Event whose Place states no locality to judge", () => {
    const html = listPage([
      anEvent({
        location: { "@type": "Place", name: "Somewhere nice" },
      }),
    ]);

    const { events, rejections } = parseCerebralValleyEvents(html);

    expect(events).toEqual([]);
    expect(rejections[0]!.field).toBe(CEREBRAL_VALLEY_LOCALITY_FIELD);
  });

  it("rejects an Event whose address is one unstructured string", () => {
    // schema.org allows it and Luma sends it; it carries no city a Bay Area criterion can read.
    const html = listPage([
      anEvent({
        location: {
          "@type": "Place",
          name: "A venue",
          address: "123 Market St, San Francisco, CA 94103",
        },
      }),
    ]);

    expect(parseCerebralValleyEvents(html).rejections[0]!.field).toBe(
      CEREBRAL_VALLEY_LOCALITY_FIELD,
    );
  });

  it("rejects an Event whose startDate stopped being an ISO instant", () => {
    const html = listPage([anEvent({ startDate: "December 1st" })]);
    const { events, rejections } = parseCerebralValleyEvents(html);

    expect(events).toEqual([]);
    expect(rejections[0]!.field).toContain("startDate");
  });

  it("rejects one bad item by index and keeps the rest of the list", () => {
    const html = listPage([anEvent(), { "@type": "Event" }, anEvent()]);
    const { events, rejections } = parseCerebralValleyEvents(html);

    expect(events).toHaveLength(2);
    expect(rejections).toHaveLength(1);
    expect(rejections[0]!.field).toMatch(/^itemListElement\.1\./);
  });

  it("reports a page with no ItemList rather than throwing", () => {
    const { events, rejections } = parseCerebralValleyEvents(
      "<html><body>nothing structured here</body></html>",
    );

    expect(events).toEqual([]);
    expect(rejections).toEqual([
      expect.objectContaining({ field: "ItemList" }),
    ]);
  });

  it("reports JSON-LD that stopped being JSON rather than throwing", () => {
    const { events, rejections } = parseCerebralValleyEvents(
      '<script type="application/ld+json">{ not json </script>',
    );

    expect(events).toEqual([]);
    expect(rejections[0]!.field).toBe("ld+json");
  });
});
