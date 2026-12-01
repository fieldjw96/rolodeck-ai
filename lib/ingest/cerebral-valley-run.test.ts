// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";

import {
  readEventSourceFixture,
  type EventSourceFixture,
} from "../testing/fixtures";
import type { AcceleratorClient, AcceleratorPage } from "./accelerator-fetch";
import {
  CEREBRAL_VALLEY_SF_URL,
  parseCerebralValleyEvents,
} from "./cerebral-valley";
import {
  CV_HOST_PAGES_PER_RUN,
  describeCerebralValleyRun,
  gatherCerebralValleyAttendance,
  isLumaEventUrl,
  LUMA_EVENT_HOST,
  lumaEventUrls,
} from "./cerebral-valley-run";
import { nameKeyOfText, type HostMatchProfile } from "./luma-event-hosts";

/**
 * The run is tested against the real captures and a client that records what it was asked for.
 * The list capture is what makes the central condition in docs/adr/0030 checkable rather than
 * promised: as taken on 2026-11-30 it names Events on `builder.aws.com`, `www.eventbrite.com`
 * and `www.meetup.com` as well as on `luma.com`, so "no request to any other host" is a claim
 * about this fixture and not about a hand-written one.
 */
let list: EventSourceFixture;
let hostsPage: EventSourceFixture;

beforeAll(async () => {
  [list, hostsPage] = await Promise.all([
    readEventSourceFixture("cerebral-valley-sf", "html"),
    readEventSourceFixture("luma-event-ok50sw32", "html"),
  ]);
});

/** A client that answers every Event page with the same capture, and writes down every URL. */
function recordingClient(
  html: () => string,
): AcceleratorClient & { readonly requested: string[] } {
  const requested: string[] = [];

  return {
    requested,
    get: (sourceUrl: string): Promise<AcceleratorPage> => {
      requested.push(sourceUrl);
      return Promise.resolve({ sourceUrl, html: html() });
    },
  };
}

const profile = (
  name: string,
  websiteHost: string | null,
): HostMatchProfile => ({
  name,
  nameKey: nameKeyOfText(name),
  websiteHost,
});

const CATALOGUE = [profile("Akkar", "akkar.com"), profile("OPTIM", "optim.vc")];

describe("isLumaEventUrl", () => {
  it("is exactly luma.com and nothing that merely ends in it", () => {
    expect(isLumaEventUrl("https://luma.com/ok50sw32")).toBe(true);
    expect(isLumaEventUrl("http://luma.com/ok50sw32")).toBe(true);

    expect(isLumaEventUrl("https://www.luma.com/ok50sw32")).toBe(false);
    expect(isLumaEventUrl("https://luma.com.example.net/ok50sw32")).toBe(false);
    expect(isLumaEventUrl("https://evil.net/?x=https://luma.com/a")).toBe(
      false,
    );
    expect(isLumaEventUrl("https://www.meetup.com/counter/events/1")).toBe(
      false,
    );
    expect(isLumaEventUrl("not a url")).toBe(false);
  });

  it("names the host the ADR's condition is written against", () => {
    expect(LUMA_EVENT_HOST).toBe("luma.com");
  });
});

describe("lumaEventUrls, against the committed list", () => {
  it("chooses the 15 luma.com Events and none of the other five", () => {
    const chosen = lumaEventUrls(parseCerebralValleyEvents(list.text).events);

    expect(chosen).toHaveLength(15);
    for (const url of chosen) {
      expect(new URL(url).host).toBe(LUMA_EVENT_HOST);
    }
  });

  it("caps at CV_HOST_PAGES_PER_RUN, which is 20", () => {
    const events = Array.from({ length: 40 }, (_unused, index) => ({
      externalId: `https://luma.com/e${index}`,
      name: `Event ${index}`,
      startDate: "2026-12-01",
      url: `https://luma.com/e${index}`,
      attendees: [],
    }));

    expect(CV_HOST_PAGES_PER_RUN).toBe(20);
    expect(lumaEventUrls(events)).toHaveLength(CV_HOST_PAGES_PER_RUN);
  });
});

describe("gatherCerebralValleyAttendance", () => {
  it("requests no URL outside cerebralvalley.ai and luma.com", async () => {
    const client = recordingClient(() => hostsPage.text);

    // The one request the Source makes itself, as the script makes it, so what is asserted
    // below is every request a run makes and not only the ones this function makes.
    await client.get(CEREBRAL_VALLEY_SF_URL);

    await gatherCerebralValleyAttendance({
      batch: parseCerebralValleyEvents(list.text),
      client,
      profiles: CATALOGUE,
    });

    const hosts = new Set(client.requested.map((url) => new URL(url).host));

    expect([...hosts].sort()).toEqual(["cerebralvalley.ai", "luma.com"]);
    // The capture names Events on all three, and not one of them was asked for.
    for (const forbidden of [
      "builder.aws.com",
      "www.eventbrite.com",
      "www.meetup.com",
    ]) {
      expect(hosts.has(forbidden)).toBe(false);
    }
  });

  it("reads one page per luma.com Event and no more", async () => {
    const client = recordingClient(() => hostsPage.text);

    const run = await gatherCerebralValleyAttendance({
      batch: parseCerebralValleyEvents(list.text),
      client,
      profiles: CATALOGUE,
    });

    expect(run.hostPagesRead).toBe(15);
    expect(client.requested).toHaveLength(15);
    expect(new Set(client.requested).size).toBe(15);
  });

  it("stops at the limit it was given", async () => {
    const client = recordingClient(() => hostsPage.text);

    const run = await gatherCerebralValleyAttendance({
      batch: parseCerebralValleyEvents(list.text),
      client,
      profiles: CATALOGUE,
      limit: 3,
    });

    expect(run.hostPagesRead).toBe(3);
    expect(client.requested).toHaveLength(3);
    // Every Event is still written, with or without a page read for it.
    expect(run.events).toHaveLength(20);
  });

  it("gives the Events it read the attendees their hosts matched", async () => {
    const client = recordingClient(() => hostsPage.text);

    const run = await gatherCerebralValleyAttendance({
      batch: parseCerebralValleyEvents(list.text),
      client,
      profiles: CATALOGUE,
      limit: 1,
    });

    const [first, second] = run.events;

    expect(first!.url).toBe("https://luma.com/ok50sw32");
    expect([...first!.attendees].sort()).toEqual(["Akkar", "OPTIM"]);
    expect(run.attendancesStated).toBe(2);

    // The second Event in the list is on builder.aws.com: written, and left with no attendees.
    expect(new URL(second!.url).host).toBe("builder.aws.com");
    expect(second!.attendees).toEqual([]);
  });

  it("leaves every Event in the batch, in list order", async () => {
    const batch = parseCerebralValleyEvents(list.text);
    const run = await gatherCerebralValleyAttendance({
      batch,
      client: recordingClient(() => hostsPage.text),
      profiles: CATALOGUE,
    });

    expect(run.events.map((event) => event.url)).toEqual(
      batch.events.map((event) => event.url),
    );
  });

  it("keeps the batch's own rejections and adds the pages' own", async () => {
    const run = await gatherCerebralValleyAttendance({
      batch: {
        events: [
          {
            externalId: "https://luma.com/e1",
            name: "An Event",
            startDate: "2026-12-01",
            url: "https://luma.com/e1",
            attendees: [],
          },
        ],
        rejections: [{ field: "earlier", reason: "from the list", raw: null }],
      },
      client: recordingClient(() => "<html>a redesign</html>"),
      profiles: CATALOGUE,
    });

    expect(run.rejections.map((rejection) => rejection.field)).toEqual([
      "earlier",
      "props.pageProps.initialData.data.hosts",
    ]);
    expect(run.events[0]!.attendees).toEqual([]);
  });

  it("asks for a page named twice only once, and gives both Events its hosts", async () => {
    const twice = {
      externalId: "https://luma.com/ok50sw32",
      name: "An Event",
      startDate: "2026-12-01",
      url: "https://luma.com/ok50sw32",
      attendees: [],
    };
    const client = recordingClient(() => hostsPage.text);

    const run = await gatherCerebralValleyAttendance({
      batch: {
        events: [twice, { ...twice, name: "The same Event" }],
        rejections: [],
      },
      client,
      profiles: CATALOGUE,
    });

    expect(client.requested).toEqual(["https://luma.com/ok50sw32"]);
    expect(run.hostPagesRead).toBe(1);
    for (const event of run.events) {
      expect([...event.attendees].sort()).toEqual(["Akkar", "OPTIM"]);
    }
  });

  it("counts a host that matched a name but not a website", async () => {
    const run = await gatherCerebralValleyAttendance({
      batch: parseCerebralValleyEvents(list.text),
      client: recordingClient(() => hostsPage.text),
      // A namesake of one of the captured hosts, living somewhere else.
      profiles: [profile("Callum Davis", "callumdavis.example")],
      limit: 1,
    });

    expect(run.attendancesStated).toBe(0);
    expect(run.hostWebsiteMismatch).toBe(1);
  });

  it("keeps an Event whose page could not be read, naming the URL", async () => {
    const failing: AcceleratorClient = {
      get: (sourceUrl: string) =>
        Promise.reject(new Error(`${sourceUrl} answered 503`)),
    };

    const run = await gatherCerebralValleyAttendance({
      batch: parseCerebralValleyEvents(list.text),
      client: failing,
      profiles: CATALOGUE,
      limit: 2,
    });

    expect(run.events).toHaveLength(20);
    expect(run.hostPagesRead).toBe(0);
    expect(run.rejections).toHaveLength(2);
    expect(run.rejections[0]!.reason).toContain("https://luma.com/");
    expect(run.rejections[0]!.reason).toContain("answered 503");
  });
});

describe("describeCerebralValleyRun", () => {
  it("prints the three counts the Ticket names", () => {
    const [line] = describeCerebralValleyRun({
      events: [],
      rejections: [],
      hostPagesRead: 15,
      attendancesStated: 2,
      hostWebsiteMismatch: 1,
    });

    expect(line).toContain("host_pages_read=15");
    expect(line).toContain("attendances_stated=2");
    expect(line).toContain("host_website_mismatch=1");
  });
});
