import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { profileInputSchema } from "../../db/profile-input";
import {
  readSpeedrunCompanyFixture,
  readSpeedrunListFixture,
  type SpeedrunCompanyFixture,
  type SpeedrunListFixture,
} from "../testing/fixtures";
import { toProfileProvenance, type ScrapedProfile } from "./scraped-profile";
import { mapSector } from "./sector";
import {
  FOUNDER_BIO_MAX_LENGTH,
  parseSpeedrunCompanies,
  parseSpeedrunCompany,
  parseSpeedrunList,
  SPEEDRUN_LIST_URL,
  SPEEDRUN_ORIGIN,
  SPEEDRUN_SOURCE,
  speedrunCompanyUrl,
  type SpeedrunCompanyPage,
} from "./speedrun";

/**
 * `speedrun-companies` is the whole list page, captured with `curl` from the URL its
 * `.meta.json` records. `speedrun-abliteration` and `speedrun-alven` are two real company pages:
 * abliteration states every optional link (LinkedIn, X, GitHub) and every founder's biography;
 * alven states neither its X nor its GitHub, and one of its four founders, Adrian Zabica, states
 * neither a title nor an introduction.
 */
let list: SpeedrunListFixture;
const companyFixtures = new Map<string, SpeedrunCompanyFixture>();

const companyFixture = (slug: string): SpeedrunCompanyFixture => {
  const found = companyFixtures.get(slug);
  if (found === undefined) throw new Error(`fixture ${slug} was not loaded`);
  return found;
};

const parsed = (slug: string): ScrapedProfile => {
  const fixture = companyFixture(slug);
  const result = parseSpeedrunCompany(fixture.html, fixture.capture);
  if (!result.success) {
    throw new Error(
      `${slug} was rejected on ${result.rejection.field}: ${result.rejection.reason}`,
    );
  }
  return result.profile;
};

beforeAll(async () => {
  list = await readSpeedrunListFixture();
  for (const slug of ["speedrun-abliteration", "speedrun-alven"]) {
    companyFixtures.set(slug, await readSpeedrunCompanyFixture(slug));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

const CAPTURE = {
  sourceUrl: "https://speedrun.a16z.com/companies/example",
  capturedAt: "2026-11-30",
} as const;

/**
 * A minimal page carrying a payload of our choosing, for the shape-change paths no captured
 * page shows today. `__NEXT_DATA__` is plain JSON, unlike YC's HTML-attribute `data-page`, so
 * nothing here needs escaping.
 */
const pageWith = (company: Record<string, unknown>): string =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { company } },
  })}</script>`;

const listPageWith = (companies: unknown): string =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { list: { companies } } },
  })}</script>`;

describe("SPEEDRUN_SOURCE and speedrunCompanyUrl", () => {
  it("names the Source a16z-speedrun", () => {
    expect(SPEEDRUN_SOURCE).toBe("a16z-speedrun");
  });

  it("builds the one page every speedrun Profile links back to", () => {
    expect(speedrunCompanyUrl("abliteration")).toBe(
      "https://speedrun.a16z.com/companies/abliteration",
    );
    expect(SPEEDRUN_LIST_URL).toBe(`${SPEEDRUN_ORIGIN}/companies`);
  });
});

describe("parseSpeedrunList", () => {
  it("yields exactly the number of entries the captured list states", () => {
    const slugs = parseSpeedrunList(list.html);

    expect(slugs).toHaveLength(79);
    expect(slugs).toContain("abliteration");
    expect(slugs).toContain("alven");
  });

  it("throws naming __NEXT_DATA__ when no such payload is in the page", () => {
    expect(() =>
      parseSpeedrunList("<html><body>Not found</body></html>"),
    ).toThrow(/__NEXT_DATA__/);
  });

  it("throws when the payload is not valid JSON", () => {
    expect(() =>
      parseSpeedrunList(
        '<script id="__NEXT_DATA__" type="application/json">{"props": truncated</script>',
      ),
    ).toThrow(/not valid JSON/);
  });

  it("throws naming the field when the list has changed shape", () => {
    expect(() => parseSpeedrunList(listPageWith("not an array"))).toThrow(
      /props\.pageProps\.list\.companies/,
    );
  });

  it("returns an empty list rather than throwing when the list is genuinely empty", () => {
    // Whether an empty list fails the run is `scripts/ingest-speedrun.ts`'s call, not this
    // parser's: a page that parses cleanly to zero slugs is a different failure than a page
    // that has stopped being readable at all.
    expect(parseSpeedrunList(listPageWith([]))).toEqual([]);
  });
});

describe("parseSpeedrunCompany, against captured pages", () => {
  it("turns abliteration's page into a validated Profile", () => {
    const { input } = parsed("speedrun-abliteration");

    expect(input.name).toBe("Abliteration.ai");
    expect(input.description).toBe(
      "Unrestricted LLMs for cybersecurity, agent testing, and defense—$7M ARR and grew 8x last month.",
    );
    expect(input.sector).toBe("ai-ml");
    expect(input.stage).toBe("not-stated");
    expect(input.website).toBe("https://abliteration.ai/");
    expect(input.location).toBe("Palo Alto, California");
  });

  it.each(["speedrun-abliteration", "speedrun-alven"])(
    "returns %s only after profileInputSchema accepts it",
    (slug) => {
      expect(profileInputSchema.safeParse(parsed(slug).input).success).toBe(
        true,
      );
    },
  );

  it("stores abliteration's founders with role, bio and linkedin, omitting a blank introduction", () => {
    expect(parsed("speedrun-abliteration").input.founders).toEqual([
      {
        name: "Devon Thomas",
        role: "Cofounder & CEO",
        bio: "Let's grow.",
        linkedin: "https://linkedin.com/in/devonthomas",
      },
      {
        name: "Jide Ogun",
        role: "Co-Founder & CTO",
        linkedin: "https://linkedin.com/in/olajideogun",
      },
    ]);
  });

  it("stores every link abliteration's page states, plus its own speedrun page", () => {
    expect(parsed("speedrun-abliteration").input.links).toEqual({
      linkedin: "https://linkedin.com/company/abliteration-ai",
      twitter: "https://x.com/abliteration_ai",
      github: "https://github.com/abliterationai",
      sourcePage: "https://speedrun.a16z.com/companies/abliteration",
    });
  });

  it("drops alven's blank X and GitHub, keeping its stated LinkedIn and its own speedrun page", () => {
    expect(parsed("speedrun-alven").input.links).toEqual({
      linkedin: "https://linkedin.com/company/alvenai",
      sourcePage: "https://speedrun.a16z.com/companies/alven",
    });
  });

  it("keeps alven's founder who states no title and no introduction, by name and link alone", () => {
    const founders = parsed("speedrun-alven").input.founders ?? [];
    const adrian = founders.find((founder) => founder.name === "Adrian Zabica");

    expect(adrian).toEqual({
      name: "Adrian Zabica",
      linkedin: "https://linkedin.com/in/adrian-zabica-1b113923b",
    });
  });

  it("keeps all four of alven's founders", () => {
    expect(parsed("speedrun-alven").input.founders).toHaveLength(4);
  });

  it("reads the one-liner, never the page's own longer description", () => {
    // alven's `description` reads "replaces human property managers"; its `oneLiner` reads
    // "replaces the need for human property managers" — different text, so this only passes if
    // the parser reads the right field.
    expect(parsed("speedrun-alven").input.description).toBe(
      "Alven is an AI employee that replaces the need for human property managers",
    );
  });

  it("never reads an email or a photograph, whatever the page carries", () => {
    const result = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "Developer tooling for warehouse robotics.",
        industries: ["Robotics"],
        logoUrl: "https://example.com/sprocket.png",
        coverImageUrl: "https://example.com/cover.png",
        founders: [
          {
            name: "Ada Example",
            photoUrl: "https://example.com/ada.png",
            email: "ada@example.com",
          },
        ],
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.founders).toEqual([{ name: "Ada Example" }]);
    expect(JSON.stringify(result.profile.input)).not.toContain("example.com");
  });
});

describe("the sector a company's industries map to", () => {
  it("reads abliteration's first industry, AI Models / Research, as ai-ml, scraped", () => {
    const { input, attribution } = parsed("speedrun-abliteration");

    expect(input.sector).toBe("ai-ml");
    expect(toProfileProvenance(attribution).sector).toBe("scraped");
  });

  it("reads alven's first industry, AI Agents, as ai-ml", () => {
    expect(parsed("speedrun-alven").input.sector).toBe("ai-ml");
  });

  it("falls through to other, attributed enriched, when no industry maps", () => {
    // "Mobile" and "Hard Tech" name a platform and a stage descriptor, not an industry, so
    // `lib/ingest/sector.ts` leaves both deliberately unmapped. "B2B" is not used here: Pear VC
    // states it as a company's only tag (Ticket #401), so it is mapped to a real Sector, and
    // using it as this test's unmapped example would collide with that.
    const result = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Mobile", "Hard Tech"],
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.sector).toBe("other");
    expect(result.sectorOutcome).toEqual({
      kind: "fellThrough",
      raw: "Mobile",
    });
  });

  it("gives other, outcome absent, enriched, when the page states no industry at all", () => {
    const result = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: [],
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.sector).toBe("other");
    expect(result.sectorOutcome).toEqual({ kind: "absent" });
    expect(toProfileProvenance(result.profile.attribution).sector).toBe(
      "enriched",
    );
  });
});

describe("sector coverage, against every company in the real list fixture", () => {
  // No company in the captured list states a first industry this maps to `other` on purpose —
  // if one ever does, name its slug here rather than letting this test fail silently.
  const DELIBERATELY_OTHER: ReadonlySet<string> = new Set();

  it("maps every company's first industry to something other than other", () => {
    const match =
      /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(
        list.html,
      );
    if (match?.[1] === undefined) {
      throw new Error("no __NEXT_DATA__ payload found in the list fixture");
    }

    const payload = JSON.parse(match[1]) as {
      props: {
        pageProps: {
          list: {
            companies: readonly { slug: string; industries: string[] }[];
          };
        };
      };
    };
    const companies = payload.props.pageProps.list.companies;

    expect(companies.length).toBeGreaterThan(0);

    for (const company of companies) {
      const first = company.industries[0];
      if (first === undefined) continue;

      const { sector } = mapSector(first);

      if (DELIBERATELY_OTHER.has(company.slug)) {
        expect(sector).toBe("other");
      } else {
        expect(sector).not.toBe("other");
      }
    }
  });
});

describe("stage", () => {
  it("is always not-stated, attributed enriched: the page states no round", () => {
    const { input, attribution } = parsed("speedrun-abliteration");

    expect(input.stage).toBe("not-stated");
    expect(toProfileProvenance(attribution).stage).toBe("enriched");
  });
});

describe("links.sourcePage", () => {
  it("is set for every speedrun Profile, whatever else the page states", () => {
    for (const slug of ["speedrun-abliteration", "speedrun-alven"]) {
      const { input, attribution } = parsed(slug);

      expect(input.links?.sourcePage).toBeDefined();
      expect(input.links?.sourcePage).toMatch(
        /^https:\/\/speedrun\.a16z\.com\/companies\//,
      );
      // Never absent, because sourcePage is always stated.
      expect(toProfileProvenance(attribution).links).toBe("scraped");
    }
  });

  it("links to the company's own slug, not the capture's sourceUrl", () => {
    const result = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Robotics"],
      }),
      {
        sourceUrl: "https://speedrun.a16z.com/companies/example",
        capturedAt: "2026-11-30",
      },
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.links?.sourcePage).toBe(
      "https://speedrun.a16z.com/companies/sprocket",
    );
  });
});

describe("founder biographies are cut to 280 characters", () => {
  it("truncates a long introduction, never rejecting it", () => {
    const introduction = "x".repeat(400);
    const result = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Robotics"],
        founders: [{ name: "Ada Example", introduction }],
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    const bio = result.profile.input.founders?.[0]?.bio;
    expect(bio).toHaveLength(FOUNDER_BIO_MAX_LENGTH);
    expect(bio).toBe(introduction.slice(0, FOUNDER_BIO_MAX_LENGTH));
  });

  it.each(["speedrun-abliteration", "speedrun-alven"])(
    "keeps every founder's bio in %s at 280 characters or fewer",
    (slug) => {
      const founders = parsed(slug).input.founders ?? [];

      for (const founder of founders) {
        if (founder.bio !== undefined) {
          expect(founder.bio.length).toBeLessThanOrEqual(
            FOUNDER_BIO_MAX_LENGTH,
          );
        }
      }
    },
  );
});

describe("parseSpeedrunCompany, against a source that has changed shape", () => {
  it("rejects HTML carrying no __NEXT_DATA__ payload, naming it", () => {
    const result = parseSpeedrunCompany(
      "<html><body>Not found</body></html>",
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("__NEXT_DATA__");
  });

  it("rejects a payload that is no longer JSON", () => {
    const result = parseSpeedrunCompany(
      '<script id="__NEXT_DATA__" type="application/json">{"props": truncated</script>',
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("__NEXT_DATA__");
  });

  it.each([
    {
      changed: "name",
      company: {
        slug: "sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Robotics"],
      },
    },
    {
      changed: "oneLiner",
      company: { slug: "sprocket", name: "Sprocket", industries: ["Robotics"] },
    },
    {
      changed: "industries",
      company: {
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: "Robotics",
      },
    },
  ])(
    "names props.pageProps.company.$changed when that field changes shape",
    ({ changed, company }) => {
      const result = parseSpeedrunCompany(pageWith(company), CAPTURE);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.rejection.field).toBe(`props.pageProps.company.${changed}`);
    },
  );

  it("rejects a website the schema will not accept, naming it", () => {
    const result = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Robotics"],
        websiteUrl: "javascript:alert(1)",
      }),
      CAPTURE,
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.rejection.field).toBe("website");
  });

  it("rejects a founder with a blank name, or a link that is not http(s), naming the field", () => {
    const blankName = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Robotics"],
        founders: [{ name: "  " }],
      }),
      CAPTURE,
    );
    expect(blankName.success).toBe(false);
    if (!blankName.success)
      expect(blankName.rejection.field).toBe("founders.0.name");

    const badLink = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Robotics"],
        founders: [{ name: "Ada Example", linkedinUrl: "javascript:alert(1)" }],
      }),
      CAPTURE,
    );
    expect(badLink.success).toBe(false);
    if (!badLink.success)
      expect(badLink.rejection.field).toBe("founders.0.linkedin");
  });

  it("ignores keys the payload gains, so a new field is not an outage", () => {
    const result = parseSpeedrunCompany(
      pageWith({
        slug: "sprocket",
        name: "Sprocket",
        oneLiner: "A sprocket company.",
        industries: ["Robotics"],
        some_new_field: { speedrun: "added this" },
      }),
      CAPTURE,
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.profile.input.name).toBe("Sprocket");
  });

  it.each([
    ["an empty list", []],
    ["null", null],
    ["no key at all", undefined],
  ])(
    "leaves founders absent, never an empty list, when the page states %s",
    (_, founders) => {
      const result = parseSpeedrunCompany(
        pageWith({
          slug: "sprocket",
          name: "Sprocket",
          oneLiner: "A sprocket company.",
          industries: ["Robotics"],
          founders,
        }),
        CAPTURE,
      );

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.profile.input.founders).toBeUndefined();
      expect(result.profile.attribution.founders).toBeNull();
    },
  );
});

describe("parseSpeedrunCompanies", () => {
  it("parses both captured pages into Profiles, each with a sourcePage", () => {
    const pages: SpeedrunCompanyPage[] = [
      "speedrun-abliteration",
      "speedrun-alven",
    ].map((slug) => companyFixture(slug));

    const batch = parseSpeedrunCompanies(pages);

    expect(batch.profiles).toHaveLength(2);
    expect(batch.rejections).toEqual([]);
    for (const profile of batch.profiles) {
      expect(profile.input.links?.sourcePage).toBeDefined();
    }
  });

  it("returns an empty batch for no pages", () => {
    expect(parseSpeedrunCompanies([])).toEqual({
      profiles: [],
      rejections: [],
      fallthrough: { unmapped: new Map(), absent: 0 },
    });
  });

  it("counts a rejected page by field without aborting the rest of the batch", () => {
    const batch = parseSpeedrunCompanies([
      companyFixture("speedrun-abliteration"),
      { html: "<html></html>", capture: CAPTURE },
    ]);

    expect(batch.profiles).toHaveLength(1);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("__NEXT_DATA__");
  });
});
