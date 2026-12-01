// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";

import {
  readEventSourceFixture,
  type EventSourceFixture,
} from "../testing/fixtures";
import {
  LUMA_HOSTS_PATH,
  matchHostsToProfiles,
  nameKeyOfText,
  normaliseWebsiteHost,
  parseLumaEventHosts,
  type HostMatchProfile,
  type LumaHost,
} from "./luma-event-hosts";

/**
 * Both captures were taken with `curl` from the URL their `.meta.json` siblings record, and are
 * committed byte-for-byte. Luma's `robots.txt` disallows neither — see the header of
 * `luma-event-hosts.ts`.
 *
 * `luma-event-ok50sw32` is an Event whose hosts state a website: five named people, four of whom
 * give a company site, which is the shape rule (a) exists for. `luma-event-80gmvbcg` is an Event
 * whose four hosts state none, which is the shape rule (b) has to survive without matching
 * anybody by accident.
 */
let withWebsites: EventSourceFixture;
let withoutWebsites: EventSourceFixture;

beforeAll(async () => {
  [withWebsites, withoutWebsites] = await Promise.all([
    readEventSourceFixture("luma-event-ok50sw32", "html"),
    readEventSourceFixture("luma-event-80gmvbcg", "html"),
  ]);
});

const host = (name: string, websiteHost: string | null): LumaHost => ({
  name,
  websiteHost,
});

const profile = (
  name: string,
  websiteHost: string | null,
): HostMatchProfile => ({
  name,
  nameKey: nameKeyOfText(name),
  websiteHost,
});

describe("normaliseWebsiteHost", () => {
  it("reduces a website to the host the comparison is on", () => {
    for (const website of [
      "https://akkar.com",
      "http://www.Akkar.com",
      "https://akkar.com/team",
      "https://AKKAR.com/",
      "akkar.com",
      "www.akkar.com/about?utm_source=luma",
      "  https://akkar.com  ",
    ]) {
      expect(normaliseWebsiteHost(website)).toBe("akkar.com");
    }
  });

  it("keeps a subdomain that is not www", () => {
    expect(normaliseWebsiteHost("https://blog.akkar.com")).toBe(
      "blog.akkar.com",
    );
  });

  it("answers null where there is nothing to compare", () => {
    for (const website of [null, undefined, "", "   ", "not a url at all"]) {
      expect(normaliseWebsiteHost(website)).toBeNull();
    }
  });

  it("answers null for something that is not a website", () => {
    // Both name a company's domain, and neither is a statement of where the company lives.
    expect(normaliseWebsiteHost("mailto:hello@akkar.com")).toBeNull();
    expect(normaliseWebsiteHost("hello@akkar.com")).toBeNull();
  });

  it("answers null for a scheme that is not the web", () => {
    expect(normaliseWebsiteHost("javascript:alert(1)")).toBeNull();
    expect(normaliseWebsiteHost("ftp://files.akkar.com")).toBeNull();
  });
});

describe("nameKeyOfText", () => {
  it("reduces a name the way profiles.name_key is generated", () => {
    // The same rule as `nameKeyOf` in `db/schema.ts`: case-folded, runs of whitespace
    // collapsed, the ends trimmed. See docs/adr/0008.
    expect(nameKeyOfText("  Acme   AI  ")).toBe("acme ai");
    expect(nameKeyOfText("ACME ai")).toBe("acme ai");
    expect(nameKeyOfText("Acme\tAI\nLabs")).toBe("acme ai labs");
  });

  it("is idempotent, so a key handed back through it is unchanged", () => {
    const key = nameKeyOfText("  Acme   AI  ");
    expect(nameKeyOfText(key)).toBe(key);
  });
});

describe("parseLumaEventHosts, against the committed captures", () => {
  it("reads the hosts of an Event whose hosts state a website", () => {
    const { hosts, rejections } = parseLumaEventHosts(withWebsites.text);

    expect(rejections).toEqual([]);
    expect(hosts).toHaveLength(5);
    expect(hosts).toContainEqual({
      name: "Callum Davis",
      websiteHost: "akkar.com",
    });
    // Stated as `https://www.akkar.com/`, so the `www.` and the trailing slash are gone and this
    // host is the same company as the one above.
    expect(hosts).toContainEqual({
      name: "Dan Taylor",
      websiteHost: "akkar.com",
    });
    expect(hosts.filter((entry) => entry.websiteHost !== null)).toHaveLength(5);
  });

  it("reads the hosts of an Event whose hosts state none", () => {
    const { hosts, rejections } = parseLumaEventHosts(withoutWebsites.text);

    expect(rejections).toEqual([]);
    expect(hosts).toHaveLength(4);
    expect(hosts.every((entry) => entry.websiteHost === null)).toBe(true);
    expect(hosts.map((entry) => entry.name)).toContain("Skylar Gu");
  });
});

describe("parseLumaEventHosts, on a page it cannot read", () => {
  it("names the path when there is no __NEXT_DATA__ at all", () => {
    const { hosts, rejections } = parseLumaEventHosts(
      "<html><body>a redesign</body></html>",
    );

    expect(hosts).toEqual([]);
    expect(rejections).toHaveLength(1);
    expect(rejections[0]!.field).toBe(LUMA_HOSTS_PATH);
    expect(LUMA_HOSTS_PATH).toBe("props.pageProps.initialData.data.hosts");
  });

  it("names the path when the payload no longer carries hosts", () => {
    const html =
      '<script id="__NEXT_DATA__" type="application/json">' +
      JSON.stringify({ props: { pageProps: { initialData: { data: {} } } } }) +
      "</script>";

    const { hosts, rejections } = parseLumaEventHosts(html);

    expect(hosts).toEqual([]);
    expect(rejections[0]!.field).toBe(LUMA_HOSTS_PATH);
  });

  it("names the path when the payload stopped being JSON", () => {
    const { hosts, rejections } = parseLumaEventHosts(
      '<script id="__NEXT_DATA__" type="application/json">{ not json </script>',
    );

    expect(hosts).toEqual([]);
    expect(rejections[0]!.field).toBe(LUMA_HOSTS_PATH);
  });

  it("reads hosts even when the payload gained fields around them", () => {
    const html =
      '<script id="__NEXT_DATA__" type="application/json">' +
      JSON.stringify({
        buildId: "whatever",
        props: {
          somethingNew: true,
          pageProps: {
            initialData: {
              data: {
                hosts: [{ name: "Acme AI", website: null, newField: 1 }],
              },
            },
          },
        },
      }) +
      "</script>";

    expect(parseLumaEventHosts(html).hosts).toEqual([
      { name: "Acme AI", websiteHost: null },
    ]);
  });
});

describe("matchHostsToProfiles", () => {
  it("(a) matches a host to a Profile sharing its website host", () => {
    // The strong rule, and the one that does the work: the host is a person, and the website is
    // what says which company they are hosting for.
    const matched = matchHostsToProfiles(
      [host("Callum Davis", "akkar.com")],
      [profile("Akkar", "akkar.com"), profile("Someone Else", "else.com")],
    );

    expect(matched.attendees).toEqual(["Akkar"]);
    expect(matched.websiteMismatches).toBe(0);
  });

  it("(a) hands over the Profile's own name, not the host's", () => {
    const matched = matchHostsToProfiles(
      [host("callum davis", normaliseWebsiteHost("https://www.Akkar.com/")!)],
      [profile("Akkar", "akkar.com")],
    );

    // The attendee string has to be a name `persistEvents` can find on `name_key`, which the
    // host's own name is not.
    expect(matched.attendees).toEqual(["Akkar"]);
    expect(nameKeyOfText(matched.attendees[0]!)).toBe("akkar");
  });

  it("(b) matches a host with no website to a Profile with no website", () => {
    const matched = matchHostsToProfiles(
      [host("Acme AI", null)],
      [profile("Acme AI", null)],
    );

    expect(matched.attendees).toEqual(["Acme AI"]);
    expect(matched.websiteMismatches).toBe(0);
  });

  it("(b) matches on the name key, not on the name as typed", () => {
    const matched = matchHostsToProfiles(
      [host("  acme   ai ", null)],
      [profile("Acme AI", null)],
    );

    expect(matched.attendees).toEqual(["Acme AI"]);
  });

  it("counts a name match whose websites disagree, and links nothing", () => {
    const matched = matchHostsToProfiles(
      [host("Acme AI", "acme-ai.dev")],
      [profile("Acme AI", "acme.com")],
    );

    expect(matched.attendees).toEqual([]);
    expect(matched.websiteMismatches).toBe(1);
  });

  it("counts a host with a website against a Profile that states none", () => {
    // Rule (b) needs both halves to state nothing. A Profile that has told us where it lives is
    // not matched by a namesake that lives somewhere else.
    const matched = matchHostsToProfiles(
      [host("Acme AI", "acme-ai.dev")],
      [profile("Acme AI", null)],
    );

    expect(matched.attendees).toEqual([]);
    expect(matched.websiteMismatches).toBe(1);
  });

  it("counts a host with no website against a Profile that states one", () => {
    const matched = matchHostsToProfiles(
      [host("Acme AI", null)],
      [profile("Acme AI", "acme.com")],
    );

    expect(matched.attendees).toEqual([]);
    expect(matched.websiteMismatches).toBe(1);
  });

  it("never makes the curator itself an attendee, by name or by website", () => {
    const matched = matchHostsToProfiles(
      [
        host("Cerebral Valley", "cerebralvalley.ai"),
        host("cerebral  valley", null),
        host("Someone", "cerebralvalley.ai"),
      ],
      [
        profile("Cerebral Valley", "cerebralvalley.ai"),
        profile("Cerebral Valley", null),
      ],
    );

    expect(matched.attendees).toEqual([]);
    // Out of scope rather than a near miss, so it is not counted either.
    expect(matched.websiteMismatches).toBe(0);
  });

  it("ignores a host that matches nothing at all", () => {
    const matched = matchHostsToProfiles(
      [host("A Person", "person.blog")],
      [profile("Acme AI", "acme.com")],
    );

    expect(matched.attendees).toEqual([]);
    expect(matched.websiteMismatches).toBe(0);
  });

  it("gives two hosts of one company one attendee, not two", () => {
    // The captured Event has three of five hosts on akkar.com. An Attendance is per company.
    const matched = matchHostsToProfiles(
      [
        host("Callum Davis", "akkar.com"),
        host("Katy Prior", "akkar.com"),
        host("Dan Taylor", normaliseWebsiteHost("https://www.akkar.com/")!),
      ],
      [profile("Akkar", "akkar.com")],
    );

    expect(matched.attendees).toEqual(["Akkar"]);
  });

  it("names every Sibling sharing a website, so none of them loses the Event", () => {
    // Two Sources both found the company. `persistEvents` links an Attendance to every Profile
    // sharing a `name_key`, and these two do not share one.
    const matched = matchHostsToProfiles(
      [host("Callum Davis", "akkar.com")],
      [profile("Akkar", "akkar.com"), profile("Akkar Robotics", "akkar.com")],
    );

    expect([...matched.attendees].sort()).toEqual(["Akkar", "Akkar Robotics"]);
  });

  it("states no attendance against an empty Catalogue", () => {
    const matched = matchHostsToProfiles([host("Acme AI", "acme.com")], []);

    expect(matched.attendees).toEqual([]);
    expect(matched.websiteMismatches).toBe(0);
  });

  it("matches the captured Event's hosts once a Profile exists for them", () => {
    const { hosts } = parseLumaEventHosts(withWebsites.text);

    const matched = matchHostsToProfiles(hosts, [
      profile("Akkar", "akkar.com"),
      profile("OPTIM", "optim.vc"),
    ]);

    expect([...matched.attendees].sort()).toEqual(["Akkar", "OPTIM"]);
  });

  it("states nothing for the captured Event whose hosts give no website", () => {
    const { hosts } = parseLumaEventHosts(withoutWebsites.text);

    // Four named people and no website between them, against a Catalogue of companies: rule (b)
    // needs a Profile with the same name and no website, and a person's name is not one.
    const matched = matchHostsToProfiles(hosts, [
      profile("Akkar", "akkar.com"),
    ]);

    expect(matched.attendees).toEqual([]);
    expect(matched.websiteMismatches).toBe(0);
  });
});
