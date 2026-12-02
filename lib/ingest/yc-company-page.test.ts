import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { profileInputSchema } from "../../db/profile-input";
import { readCompanyFixture, type CompanyFixture } from "../testing/fixtures";
import { toProfileProvenance, type ScrapedProfile } from "./scraped-profile";
import {
  parseCompanyPage,
  parseCompanyPages,
  type CompanyPage,
} from "./yc-company-page";

/**
 * Every fixture under `db/fixtures/` was captured with `curl` from the URL its `.meta.json`
 * sibling records, and is committed byte-for-byte. They differ from each other in the ways
 * this parser can actually tell apart:
 *
 * - `yc-stripe`   — every field present, several industry tags, a large team.
 * - `yc-razorpay` — a description several thousand characters long.
 * - `yc-buxfer`   — a blank long description, so the one-liner is what a Profile gets, and a
 *                   team of one, which is the bottom of the stage ladder.
 * - `yc-lawdingo` — a real page with no team size, so there is no `stage` to derive, and the
 *                   Profile's stage is `not-stated` rather than the company rejected.
 *
 * All four state `ycdc_status` `Active` and are included in `CLEAN` below. `yc-dropbox` is a
 * fifth real page, deliberately not in `CLEAN`: it lists no industries at all, so its sector
 * would be `other` rather than the company rejected, attributed `enriched` — but it also states
 * `ycdc_status` `Public`, so the raw capture is itself one of this file's rejection fixtures.
 * Its own describe block below reads it two ways: as captured, for the rejection, and through
 * `dropboxActive`, a copy with status forced to `Active`, for the sector assertion the real page
 * used to make before Ticket #385.
 */
const CLEAN = ["yc-stripe", "yc-razorpay", "yc-buxfer", "yc-lawdingo"] as const;

const fixtures = new Map<string, CompanyFixture>();

const fixture = (slug: string): CompanyFixture => {
  const found = fixtures.get(slug);
  if (found === undefined) throw new Error(`fixture ${slug} was not loaded`);
  return found;
};

/** `yc-dropbox` as captured, with `ycdc_status` forced to `Active`. */
const dropboxActive = (): string =>
  fixture("yc-dropbox").html.replace(
    "ycdc_status&quot;:&quot;Public&quot;",
    "ycdc_status&quot;:&quot;Active&quot;",
  );

const parsed = (slug: string): ScrapedProfile => {
  const result = parseCompanyPage(fixture(slug).html, fixture(slug).capture);
  if (!result.success) {
    throw new Error(
      `${slug} was rejected on ${result.rejection.field}: ${result.rejection.reason}`,
    );
  }
  return result.profile;
};

/** `yc-dropbox`, read through `dropboxActive`, as a Profile rather than a rejection. */
const dropboxActiveParsed = (): ScrapedProfile => {
  const result = parseCompanyPage(
    dropboxActive(),
    fixture("yc-dropbox").capture,
  );
  if (!result.success) {
    throw new Error(
      `dropboxActive was rejected on ${result.rejection.field}: ${result.rejection.reason}`,
    );
  }
  return result.profile;
};

beforeAll(async () => {
  for (const slug of [...CLEAN, "yc-dropbox"]) {
    fixtures.set(slug, await readCompanyFixture(slug));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * A minimal page carrying a payload of our choosing. This is for the shape-change paths — a
 * field that changes type, a payload that stops being JSON — which by definition no captured
 * page shows today. Everything about what the source *currently* looks like is asserted
 * against the fixtures above; nothing here stands in for one.
 */
const htmlEscape = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * Every synthetic payload built here states `ycdc_status` `Active` unless the caller's own
 * `company` object says otherwise: these tests are about shapes other than status, and a
 * payload failing on a field the test does not mean to exercise would shadow the one it does.
 * See `yc-dropbox`'s own describe block for the tests that are about status itself.
 */
const pageWith = (company: Record<string, unknown>): string =>
  `<div id="app" data-page="${htmlEscape(
    JSON.stringify({
      props: { company: { ycdc_status: "Active", ...company } },
    }),
  )}"></div>`;

const CAPTURE = {
  sourceUrl: "https://www.ycombinator.com/companies/example",
  capturedAt: "2026-09-03",
} as const;

describe("parseCompanyPage, against captured pages", () => {
  it("turns a captured page into a validated Profile", () => {
    const { input } = parsed("yc-stripe");

    expect(input.name).toBe("Stripe");
    // Raw tag "Banking as a Service", mapped onto the controlled vocabulary.
    expect(input.sector).toBe("fintech");
    expect(input.stage).toBe("growth");
    expect(input.website).toBe("http://stripe.com");
    expect(input.description).toContain(
      "economic infrastructure for the internet",
    );
  });

  it.each(CLEAN)(
    "returns %s only after profileInputSchema accepts it",
    (slug) => {
      expect(profileInputSchema.safeParse(parsed(slug).input).success).toBe(
        true,
      );
    },
  );

  it.each(CLEAN)("leaves no HTML entities in %s's text", (slug) => {
    const { input } = parsed(slug);

    for (const value of [input.name, input.description, input.sector]) {
      expect(value).not.toMatch(/&(?:amp|quot|lt|gt|#\d+);/);
    }
  });

  it.each([
    ["yc-stripe", "fintech"],
    ["yc-razorpay", "fintech"],
    ["yc-buxfer", "fintech"],
    ["yc-lawdingo", "vertical-saas"],
  ] as const)(
    "reads %s's sector %s, scraped, the same as reading tags[0] alone did",
    (slug, sector) => {
      const { input, attribution } = parsed(slug);

      expect(input.sector).toBe(sector);
      expect(toProfileProvenance(attribution).sector).toBe("scraped");
    },
  );

  it("carries a description several thousand characters long without truncating it", () => {
    const { description } = parsed("yc-razorpay").input;

    expect(description.length).toBeGreaterThan(4000);
    expect(description).toContain("Razorpay");
  });

  it("falls back to the one-liner when a page's long description is blank", () => {
    const { input } = parsed("yc-buxfer");

    expect(input.name).toBe("Buxfer");
    expect(input.description).toContain("spending decisions");
    // The bottom of the stage ladder, from a team of one.
    expect(input.stage).toBe("pre-seed");
  });

  it("keeps a page that lists no industries, its sector `other` rather than rejected", () => {
    const { input, attribution } = dropboxActiveParsed();

    expect(input.name).toBe("Dropbox");
    expect(input.sector).toBe("other");
    // The page stated nothing; this pipeline chose `other`. See docs/adr/0015, which this
    // applies to `sector` the same way it already applies to `stage`.
    expect(attribution.sector).toEqual({
      ...fixture("yc-dropbox").capture,
      provenance: "enriched",
    });
  });

  it("logs a distinct event for an absent tag than for one it does not recognise", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    parseCompanyPage(dropboxActive(), fixture("yc-dropbox").capture);
    const absentEvent = (
      JSON.parse(logSpy.mock.calls[0]![0] as string) as { event: string }
    ).event;

    logSpy.mockClear();

    parseCompanyPage(
      pageWith({
        name: "Sprocket",
        tags: ["Underwater Basket Weaving"],
        one_liner: "Baskets.",
        team_size: 10,
      }),
      CAPTURE,
    );
    const unrecognisedEvent = (
      JSON.parse(logSpy.mock.calls[0]![0] as string) as { event: string }
    ).event;

    expect(absentEvent).toBe("sector_absent");
    expect(unrecognisedEvent).toBe("sector_mapped_to_other");
    expect(absentEvent).not.toBe(unrecognisedEvent);
  });

  it("keeps a page with no team size, its stage `not-stated` rather than guessed", () => {
    const { input, attribution } = parsed("yc-lawdingo");

    expect(input.name).toBe("Lawdingo");
    expect(input.stage).toBe("not-stated");
    // The page did not state it; this pipeline wrote the marker. See docs/adr/0015.
    expect(attribution.stage).toEqual({
      ...fixture("yc-lawdingo").capture,
      provenance: "enriched",
    });
  });

  it("keeps `not-stated` for a team size of zero, which names no band", () => {
    const result = parseCompanyPage(
      pageWith({
        name: "Sprocket",
        tags: ["Robotics"],
        one_liner: "Arms.",
        team_size: 0,
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.stage).toBe("not-stated");
  });
});

describe("sector, read from every tag rather than tags[0] alone", () => {
  const sectorOf = (tags: string[]) => {
    const result = parseCompanyPage(
      pageWith({
        name: "Sprocket",
        one_liner: "Developer tooling for warehouse robotics.",
        tags,
        team_size: 10,
      }),
      CAPTURE,
    );

    if (!result.success) {
      throw new Error(
        `rejected on ${result.rejection.field}: ${result.rejection.reason}`,
      );
    }

    return result;
  };

  it("walks past a first tag that is a stage descriptor to a later tag the table maps", () => {
    const result = sectorOf(["Hard Tech", "Fintech"]);

    expect(result.profile.input.sector).toBe("fintech");
    expect(result.sectorOutcome).toEqual({ kind: "mapped" });
    expect(toProfileProvenance(result.profile.attribution).sector).toBe(
      "scraped",
    );
  });

  it("falls through on the first tag, naming it, when no tag maps", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = sectorOf(["Crypto", "Hard Tech"]);

    expect(result.profile.input.sector).toBe("other");
    expect(result.sectorOutcome).toEqual({
      kind: "fellThrough",
      raw: "Crypto",
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = JSON.parse(logSpy.mock.calls[0]![0] as string) as {
      event: string;
      raw: string;
      tags: string[];
    };
    expect(line.event).toBe("sector_mapped_to_other");
    expect(line.raw).toBe("Crypto");
    expect(line.tags).toEqual(["Crypto", "Hard Tech"]);
  });

  it("reads past a tag the table maps to other on purpose, to a later real tag", () => {
    const result = sectorOf(["Nonprofit", "Education"]);

    expect(result.profile.input.sector).toBe("vertical-saas");
    expect(result.sectorOutcome).toEqual({ kind: "mapped" });
  });

  it("lands on other, outcome mapped, when every tag is the table's deliberate other", () => {
    const result = sectorOf(["Nonprofit", "Deep Tech"]);

    expect(result.profile.input.sector).toBe("other");
    expect(result.sectorOutcome).toEqual({ kind: "mapped" });
  });

  it.each([
    ["an empty list", []],
    ["a list of only blank strings", ["  "]],
  ])("gives other, outcome absent, provenance enriched, for %s", (_, tags) => {
    const result = sectorOf(tags);

    expect(result.profile.input.sector).toBe("other");
    expect(result.sectorOutcome).toEqual({ kind: "absent" });
    expect(toProfileProvenance(result.profile.attribution).sector).toBe(
      "enriched",
    );
  });
});

describe("provenance", () => {
  it("attributes every populated field to the page and day it was captured", () => {
    const { input, attribution } = parsed("yc-stripe");
    const { capture } = fixture("yc-stripe");

    for (const field of ["name", "description", "sector", "website"] as const) {
      expect(attribution[field]).toEqual({ ...capture, provenance: "scraped" });
    }

    expect(capture.sourceUrl).toBe(
      "https://www.ycombinator.com/companies/stripe",
    );
    expect(input.website).toBeDefined();
  });

  it("marks stage enriched, because the page states headcount and never a funding round", () => {
    expect(parsed("yc-stripe").attribution.stage).toEqual({
      ...fixture("yc-stripe").capture,
      provenance: "enriched",
    });
  });

  it("narrows an absent tag's sector to enriched, and a stated one's to scraped", () => {
    expect(toProfileProvenance(dropboxActiveParsed().attribution).sector).toBe(
      "enriched",
    );
    expect(toProfileProvenance(parsed("yc-stripe").attribution).sector).toBe(
      "scraped",
    );
  });

  it("reads yc-dropbox's stated location San Francisco, attributed scraped", () => {
    const { input, attribution } = dropboxActiveParsed();

    expect(input.location).toBe("San Francisco");
    expect(attribution.location).toEqual({
      ...fixture("yc-dropbox").capture,
      provenance: "scraped",
    });
  });

  it.each([
    ["yc-stripe", "San Francisco"],
    ["yc-buxfer", "San Francisco"],
    ["yc-lawdingo", "New York City, NY"],
    ["yc-razorpay", "Bengaluru, India"],
  ] as const)(
    "reads %s's stated location %s, attributed scraped",
    (slug, location) => {
      const { input, attribution } = parsed(slug);

      expect(input.location).toBe(location);
      expect(attribution.location).toEqual({
        ...fixture(slug).capture,
        provenance: "scraped",
      });
    },
  );

  it.each([
    ["null", null],
    ["blank", "  "],
  ])(
    "records no location, provenance null, when the page's location is %s",
    (_, location) => {
      const result = parseCompanyPage(
        pageWith({
          name: "Sprocket",
          one_liner: "Developer tooling for warehouse robotics.",
          tags: ["Robotics"],
          team_size: 10,
          location,
        }),
        CAPTURE,
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.profile.input.location).toBeUndefined();
      expect(result.profile.attribution.location).toBeNull();
    },
  );

  it("records no website provenance when the page lists no website", () => {
    // The real capture with one value emptied: the no-website branch is not something any
    // page we hold currently shows, and the assertion below fails loudly if the fixture ever
    // stops containing the value this replaces, rather than quietly testing nothing.
    const withoutWebsite = fixture("yc-stripe").html.replace(
      "website&quot;:&quot;http://stripe.com&quot;",
      "website&quot;:&quot;&quot;",
    );
    expect(withoutWebsite).not.toBe(fixture("yc-stripe").html);

    const result = parseCompanyPage(
      withoutWebsite,
      fixture("yc-stripe").capture,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.website).toBeUndefined();
    expect(result.profile.attribution.website).toBeNull();
  });

  it("narrows attribution to the shape the profiles column takes", () => {
    expect(toProfileProvenance(parsed("yc-stripe").attribution)).toEqual({
      name: "scraped",
      description: "scraped",
      sector: "scraped",
      stage: "enriched",
      website: "scraped",
      location: "scraped",
      founders: "scraped",
      links: "scraped",
    });
  });

  it("narrows a missing website to a null provenance", () => {
    const { attribution } = parsed("yc-stripe");

    expect(
      toProfileProvenance({ ...attribution, website: null }).website,
    ).toBeNull();
  });
});

describe("parseCompanyPage, against a source that has changed shape", () => {
  it("returns no record and does not throw on empty HTML", () => {
    const batch = parseCompanyPages([{ html: "", capture: CAPTURE }]);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("data-page");
  });

  it("rejects HTML carrying no page payload", () => {
    const result = parseCompanyPage(
      "<html><body>Not found</body></html>",
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("data-page");
  });

  it("rejects a payload that is no longer JSON", () => {
    const result = parseCompanyPage(
      `<div data-page="{&quot;props&quot;: truncated"></div>`,
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("data-page");
  });

  it.each([
    { changed: "name", company: { tags: ["Fintech"], team_size: 10 } },
    {
      changed: "tags",
      company: { name: "Sprocket", tags: "Fintech", team_size: 10 },
    },
    {
      changed: "team_size",
      company: { name: "Sprocket", tags: ["Fintech"], team_size: "ten" },
    },
    {
      changed: "location",
      company: {
        name: "Sprocket",
        tags: ["Fintech"],
        team_size: 10,
        location: 94107,
      },
    },
  ])(
    "names props.company.$changed when that field changes shape",
    ({ changed, company }) => {
      const result = parseCompanyPage(pageWith(company), CAPTURE);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.rejection.field).toBe(`props.company.${changed}`);
    },
  );

  it("rejects a payload with no status, naming status rather than YC's own ycdc_status key", () => {
    // Built directly rather than through `pageWith`, which defaults every synthetic payload to
    // an Active status for the tests that are not about status at all.
    const html = `<div data-page="${htmlEscape(
      JSON.stringify({
        props: {
          company: { name: "Sprocket", tags: ["Fintech"], team_size: 10 },
        },
      }),
    )}"></div>`;
    const result = parseCompanyPage(html, CAPTURE);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("status");
  });

  it("rejects a non-string status, naming status", () => {
    const result = parseCompanyPage(
      pageWith({
        name: "Sprocket",
        tags: ["Fintech"],
        team_size: 10,
        ycdc_status: 1,
      }),
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("status");
  });

  it("names props.company when the payload carries no company at all", () => {
    const result = parseCompanyPage(
      `<div data-page="${htmlEscape(JSON.stringify({ props: {} }))}"></div>`,
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("props.company");
  });

  it("ignores keys the payload gains, so a new field is not an outage", () => {
    const result = parseCompanyPage(
      pageWith({
        name: "Sprocket",
        one_liner: "Developer tooling for warehouse robotics.",
        tags: ["Robotics"],
        team_size: 10,
        some_new_field: { yc: "added this" },
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.stage).toBe("seed");
  });

  it("decodes entities in one pass, so escaped markup in the source's own prose survives", () => {
    const description = 'Tooling for "R&D" teams <at scale>.';
    const result = parseCompanyPage(
      pageWith({
        name: "Sprocket",
        long_description: description,
        tags: ["Robotics"],
        team_size: 10,
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.description).toBe(description);
  });

  it("rejects a website the schema will not accept, naming it", () => {
    const result = parseCompanyPage(
      pageWith({
        name: "Sprocket",
        one_liner: "Developer tooling.",
        tags: ["Robotics"],
        team_size: 10,
        website: "javascript:alert(1)",
      }),
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("website");
  });
});

describe("status", () => {
  it("rejects yc-dropbox, as captured, because its own page states status Public, not Active", () => {
    const result = parseCompanyPage(
      fixture("yc-dropbox").html,
      fixture("yc-dropbox").capture,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("status");
    expect(result.rejection.reason).toContain("Dropbox");
    expect(result.rejection.reason).toContain("Public");
    // And the name as its own key, which is what archives a Dropbox already in the Catalogue
    // rather than leaving the exit only counted. See docs/adr/0031.
    expect(result.rejection.exited).toBe("Dropbox");
  });

  it("carries no name on a rejection that is not a stated exit", () => {
    const result = parseCompanyPage(
      pageWith({ name: "  ", tags: ["Robotics"], team_size: 10 }),
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).not.toBe("status");
    expect(result.rejection.exited).toBeUndefined();
  });

  it.each(["Public", "Acquired", "Inactive"])(
    "rejects a page that states status %s, not Active",
    (status) => {
      const result = parseCompanyPage(
        pageWith({
          name: "Sprocket",
          tags: ["Robotics"],
          team_size: 10,
          ycdc_status: status,
        }),
        CAPTURE,
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.rejection.field).toBe("status");
      expect(result.rejection.reason).toBe(
        `"Sprocket" states status "${status}", not Active`,
      );
    },
  );

  it("admits a page whose status is Active regardless of case", () => {
    const result = parseCompanyPage(
      pageWith({
        name: "Sprocket",
        one_liner: "Developer tooling.",
        tags: ["Robotics"],
        team_size: 10,
        ycdc_status: "active",
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
  });

  it.each(CLEAN)(
    "parses %s, which states status Active, to a Company Profile",
    (slug) => {
      expect(parsed(slug).input.name).toBeTruthy();
    },
  );
});

describe("parseCompanyPages", () => {
  it("reports how many candidates were rejected, and the field that failed each", () => {
    // No captured fixture is rejected any longer: a company with no sector or no stage is now
    // kept. A candidate with neither a long description nor a one-liner still has nothing to
    // show on a card, and rejecting it is still right — that is the one way left to fail here.
    const noDescription: CompanyPage = {
      html: pageWith({ name: "Sprocket", tags: ["Robotics"], team_size: 10 }),
      capture: CAPTURE,
    };

    const batch = parseCompanyPages([
      ...CLEAN.map((slug) => fixture(slug)),
      noDescription,
    ]);

    expect(batch.profiles).toHaveLength(CLEAN.length);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections.map((rejection) => rejection.field)).toEqual([
      "description",
    ]);
  });

  it("returns an empty batch for no pages", () => {
    expect(parseCompanyPages([])).toEqual({
      profiles: [],
      rejections: [],
      fallthrough: { unmapped: new Map(), absent: 0 },
    });
  });

  it("tallies no unmapped label across the committed pages, and one absent tag, yc-dropbox's", () => {
    const batch = parseCompanyPages([
      ...CLEAN.map((slug) => fixture(slug)),
      { html: dropboxActive(), capture: fixture("yc-dropbox").capture },
    ]);

    expect(batch.fallthrough).toEqual({ unmapped: new Map(), absent: 1 });
  });
});

describe("the founders and links a page states", () => {
  const SPROCKET = {
    name: "Sprocket",
    one_liner: "Developer tooling for warehouse robotics.",
    tags: ["Robotics"],
    team_size: 10,
  };

  const parsedPage = (company: Record<string, unknown>) => {
    const result = parseCompanyPage(
      pageWith({ ...SPROCKET, ...company }),
      CAPTURE,
    );
    if (!result.success) {
      throw new Error(
        `rejected on ${result.rejection.field}: ${result.rejection.reason}`,
      );
    }
    return result.profile;
  };

  const rejectionField = (company: Record<string, unknown>) => {
    const result = parseCompanyPage(
      pageWith({ ...SPROCKET, ...company }),
      CAPTURE,
    );
    return result.success ? undefined : result.rejection.field;
  };

  it("stores each founder's stated name, role and links, and no biography where the page states none", () => {
    // Stripe's founders have an empty `founder_bio`: stored without one, not rejected.
    expect(parsed("yc-stripe").input.founders).toEqual([
      {
        name: "Patrick Collison",
        role: "Founder/CEO",
        linkedin: "https://www.linkedin.com/in/patrickcollison/",
        twitter: "https://twitter.com/patrickc",
      },
      {
        name: "John Collison",
        role: "Founder/President",
        linkedin: "https://www.linkedin.com/in/johnbcollison/",
        twitter: "https://twitter.com/collision",
      },
    ]);
  });

  it("carries a founder's biography as stated, and drops only the links the page left blank", () => {
    const [amit, shashank] = parsed("yc-buxfer").input.founders ?? [];

    expect(amit?.bio).toMatch(/^Amit Manjhi is a 3x founder/);
    expect(shashank).toEqual({
      name: "Shashank Pandit",
      role: "Founder",
      linkedin: "https://www.linkedin.com/in/shashankpandit",
    });
  });

  it("stores a one-word biography exactly as stated", () => {
    const founders = parsedPage({
      founders: [
        { full_name: "Ada Example", title: "", founder_bio: "Retired" },
      ],
    }).input.founders;

    expect(founders).toEqual([{ name: "Ada Example", bio: "Retired" }]);
  });

  it("stores the company's own links beyond its website, and only those it states", () => {
    expect(parsed("yc-stripe").input.links).toEqual({
      linkedin: "https://www.linkedin.com/company/stripe/",
      twitter: "https://twitter.com/stripe",
      github: "https://github.com/stripe",
    });
    // Buxfer's `linkedin_url` is an empty string and its `github_url` is null.
    expect(parsed("yc-buxfer").input.links).toEqual({
      twitter: "https://twitter.com/buxfer",
    });
  });

  it("attributes both scraped when the page states them, since nothing about them is derived", () => {
    const { attribution } = parsed("yc-stripe");

    expect(attribution.founders).toEqual({
      ...fixture("yc-stripe").capture,
      provenance: "scraped",
    });
    expect(attribution.links).toEqual({
      ...fixture("yc-stripe").capture,
      provenance: "scraped",
    });
  });

  it("leaves links absent, and their provenance null, when every one the page carries is blank", () => {
    // Lawdingo's company `linkedin_url` and `twitter_url` are empty and its `github_url` null.
    const { input, attribution } = parsed("yc-lawdingo");

    expect(input.links).toBeUndefined();
    expect(attribution.links).toBeNull();
  });

  it.each([
    ["an empty list", []],
    ["null", null],
    ["no key at all", undefined],
  ])(
    "leaves founders absent, never an empty list, when the page states %s",
    (_, founders) => {
      const { input, attribution } = parsedPage({ founders });

      expect(input.founders).toBeUndefined();
      expect(attribution.founders).toBeNull();
    },
  );

  it("never reads an email or a photograph, whatever the page carries", () => {
    const founders = parsedPage({
      founders: [
        {
          full_name: "Ada Example",
          has_email: true,
          avatar_thumb_url: "https://example.com/ada.png",
        },
      ],
    }).input.founders;

    expect(founders).toEqual([{ name: "Ada Example" }]);
  });

  it("rejects a founder list that has changed shape, naming the field", () => {
    expect(rejectionField({ founders: [{ name: "Ada Example" }] })).toBe(
      "props.company.founders.0.full_name",
    );
    expect(rejectionField({ founders: "Ada Example" })).toBe(
      "props.company.founders",
    );
  });

  it("rejects a founder with a blank name, or a link that is not http(s), naming the field", () => {
    expect(rejectionField({ founders: [{ full_name: "  " }] })).toBe(
      "founders.0.name",
    );
    expect(
      rejectionField({
        founders: [
          { full_name: "Ada Example", twitter_url: "javascript:alert(1)" },
        ],
      }),
    ).toBe("founders.0.twitter");
    expect(rejectionField({ github_url: "not a url" })).toBe("links.github");
  });
});
