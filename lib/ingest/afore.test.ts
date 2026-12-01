// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";

import { profileInputSchema } from "../../db/profile-input";
import { isBayArea } from "../location/bay-area";
import {
  readAcceleratorFixture,
  type AcceleratorFixture,
} from "../testing/fixtures";
import { AFORE_SOURCE, parseAforePortfolio } from "./afore";
import { toProfileProvenance } from "./scraped-profile";

/**
 * `db/fixtures/afore-portfolio.html` was captured with `curl` from the URL its `.meta.json`
 * sibling records, and is committed byte-for-byte. It is Afore Capital's own "Portfolio" page,
 * allowed by its empty `robots.txt` for every client — see the pull request description.
 */
let fixture: AcceleratorFixture;

beforeAll(async () => {
  fixture = await readAcceleratorFixture("afore-portfolio");
});

/** Counted off the same anchor `parseAforePortfolio` matches on, not off its own output. */
function entryCount(html: string): number {
  return [
    ...html.matchAll(
      /<a href="[^"]*" target="_blank" class="link-block-2 w-inline-block">/g,
    ),
  ].length;
}

describe("parseAforePortfolio, against the captured page", () => {
  it("accounts for every entry the page's own markup carries, as a Profile or a rejection", () => {
    const batch = parseAforePortfolio(fixture.html, fixture.capture);

    expect(batch.profiles.length + batch.rejections.length).toBe(
      entryCount(fixture.html),
    );
    expect(entryCount(fixture.html)).toBe(100);

    for (const profile of batch.profiles) {
      expect(profileInputSchema.safeParse(profile.input).success).toBe(true);
    }
  });

  it("rejects exactly the fourteen acquisitions, naming aquire_tag and the acquirer as the reason", () => {
    const { rejections } = parseAforePortfolio(fixture.html, fixture.capture);

    const aquired = rejections.filter(
      (rejection) => rejection.field === "aquire_tag",
    );
    expect(aquired).toHaveLength(14);

    const kubecost = aquired.find((rejection) =>
      rejection.reason.toLowerCase().includes("ibm"),
    );
    expect(kubecost?.reason).toBe("ACQ. BY IBM");
    // And the name, which is what the archiving looks the company up by. See docs/adr/0031.
    expect(kubecost?.exited).toBe("Kubecost");
    expect(
      aquired.filter((rejection) => rejection.exited === undefined),
    ).toEqual([]);
  });

  it("reads name, website, description, sector and location off a known entry", () => {
    const { profiles } = parseAforePortfolio(fixture.html, fixture.capture);

    const agentOps = profiles.find(
      (profile) => profile.input.name === "AgentOps",
    );
    expect(agentOps?.input.website).toBe("https://www.agentops.ai/");
    expect(agentOps?.input.description).toContain(
      "benchmarking, testing, and compliance",
    );
    expect(agentOps?.input.sector).toBe("ai-ml");
    expect(agentOps?.input.location).toBe("Bay Area");
  });

  it("reads the last entry's own location, not the page's trailing Load more button", () => {
    const { profiles } = parseAforePortfolio(fixture.html, fixture.capture);

    const winnie = profiles.find((profile) => profile.input.name === "Winnie");
    expect(winnie?.input.location).toBe("Bay Area");
    expect(winnie).toBeDefined();

    for (const profile of profiles) {
      if (profile.input.location !== undefined) {
        expect(profile.input.location).not.toMatch(/load more/i);
      }
    }
  });

  it("counts 42 Bay Area entries kept (of the page's own 52, ten were acquired and rejected), every one of which the Deck's area filter deals", () => {
    const { profiles } = parseAforePortfolio(fixture.html, fixture.capture);

    const bayArea = profiles.filter(
      (profile) => profile.input.location === "Bay Area",
    );
    expect(bayArea).toHaveLength(42);

    for (const profile of bayArea) {
      expect(isBayArea(profile.input.location ?? null)).toBe(true);
    }
  });

  it("records every accepted Profile as not-stated: every stage badge in this capture is invisible", () => {
    const { profiles } = parseAforePortfolio(fixture.html, fixture.capture);

    expect(profiles.length).toBeGreaterThan(0);
    for (const profile of profiles) {
      expect(profile.input.stage).toBe("not-stated");
      expect(profile.attribution.stage.provenance).toBe("enriched");
    }
  });

  it("maps every tag in the fixture to a real Sector, except Web3 and the one blank tag", () => {
    const { profiles } = parseAforePortfolio(fixture.html, fixture.capture);

    const others = profiles.filter(
      (profile) => profile.input.sector === "other",
    );
    expect(others.map((profile) => profile.input.name).sort()).toEqual(
      ["Florida St.", "Stag"].sort(),
    );
  });

  it("tallies the page's own fallthrough exactly: one Web3, one blank", () => {
    const batch = parseAforePortfolio(fixture.html, fixture.capture);

    expect(batch.fallthrough).toEqual({
      unmapped: new Map([
        ["web3", 1],
        ["", 1],
      ]),
      absent: 0,
    });
  });

  it("attributes name, description, sector and website to the page, and a not-stated stage to our own rule", () => {
    const { profiles } = parseAforePortfolio(fixture.html, fixture.capture);
    const first = profiles[0]!;

    expect(first.attribution.name).toEqual({
      ...fixture.capture,
      provenance: "scraped",
    });
    expect(first.attribution.website).toEqual({
      ...fixture.capture,
      provenance: "scraped",
    });
    expect(first.attribution.stage).toEqual({
      ...fixture.capture,
      provenance: "enriched",
    });
  });

  it("narrows to the shape the profiles column takes", () => {
    const { profiles } = parseAforePortfolio(fixture.html, fixture.capture);

    expect(toProfileProvenance(profiles[0]!.attribution)).toEqual({
      name: "scraped",
      description: "scraped",
      sector: "scraped",
      stage: "enriched",
      website: "scraped",
      location: "scraped",
      founders: null,
      links: null,
    });
  });
});

describe("the Source slug", () => {
  it("is a lowercase slug persistProfiles will accept", () => {
    expect(AFORE_SOURCE).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });
});

describe("parseAforePortfolio, against pages that have changed shape or state an exit", () => {
  const CAPTURE = {
    sourceUrl: "https://www.afore.vc/portfolio",
    capturedAt: "2026-11-30",
  } as const;

  it("rejects a page carrying no portfolio entries at all, naming the widget's own anchor class", () => {
    const batch = parseAforePortfolio(
      "<html><body>Not found</body></html>",
      CAPTURE,
    );

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("link-block-2");
  });

  const STAGE_SLUGS = [
    "pre-seed",
    "series-a",
    "series-b",
    "series-c",
    "series-d",
    "series-e",
    "ipo",
  ] as const;

  const STAGE_LABELS: Record<(typeof STAGE_SLUGS)[number], string> = {
    "pre-seed": "Pre-Seed",
    "series-a": "Series a",
    "series-b": "Series b",
    "series-c": "Series c",
    "series-d": "Series D",
    "series-e": "Series E",
    ipo: "IPO",
  };

  const stageDivs = (
    visible: (typeof STAGE_SLUGS)[number] | undefined,
  ): string =>
    STAGE_SLUGS.map((slug) => {
      const classes = slug === visible ? slug : `${slug} w-condition-invisible`;
      return `<div class="portfolio__company-stage ${classes}"><div class="t-12">${STAGE_LABELS[slug]}</div></div>`;
    }).join("");

  const entry = ({
    href = "https://example.com/",
    name = "Sprocket",
    tag = "AI",
    description = "Developer tooling.",
    location = "Bay Area",
    aquireTag = "",
    visibleStage = undefined,
  }: {
    href?: string;
    name?: string;
    tag?: string;
    description?: string;
    location?: string;
    aquireTag?: string;
    visibleStage?: (typeof STAGE_SLUGS)[number];
  }): string =>
    `<a href="${href}" target="_blank" class="link-block-2 w-inline-block">` +
    `<div class="mar-bot-16"><div class="horizontal-top-start gap-16">${stageDivs(
      visibleStage,
    )}</div></div>` +
    `<div class="mar-bot-16"><div class="horizontal-center-space-between">` +
    `<h3 class="t-48">${name}</h3>` +
    `<div fs-cmsfilter-field="tag" class="f-roboto t-24">${tag}</div></div>` +
    `<div class="horizontal-center-space-between">` +
    `<h3 class="t-48 aquire_tag${aquireTag === "" ? " w-dyn-bind-empty" : ""}">${aquireTag}</h3>` +
    `</div></div>` +
    `<div><div class="horizontal-center-space-between _1">` +
    `<p class="t-16">${description}</p>` +
    `<div class="f-roboto t-24 text-semi-bold text-all-caps">${location}</div>` +
    `</div></div></a>`;

  it("rejects an entry whose aquire_tag has text, naming aquire_tag and the text as the reason", () => {
    const batch = parseAforePortfolio(
      entry({ aquireTag: "ACQ. BY EXAMPLE" }),
      CAPTURE,
    );

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("aquire_tag");
    expect(batch.rejections[0]?.reason).toBe("ACQ. BY EXAMPLE");
    expect(batch.rejections[0]?.exited).toBe("Sprocket");
  });

  it("rejects a visible ipo stage the same way an acquisition is rejected", () => {
    const batch = parseAforePortfolio(entry({ visibleStage: "ipo" }), CAPTURE);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("aquire_tag");
    expect(batch.rejections[0]?.reason).toBe("IPO");
    expect(batch.rejections[0]?.exited).toBe("Sprocket");
  });

  it("derives a stated round from the one visible stage badge", () => {
    const batch = parseAforePortfolio(
      entry({ visibleStage: "series-a" }),
      CAPTURE,
    );

    expect(batch.profiles[0]?.input.stage).toBe("series-a");
    expect(batch.profiles[0]?.attribution.stage.provenance).toBe("scraped");
  });

  it("rejects an entry with no name, naming h3.t-48", () => {
    const batch = parseAforePortfolio(entry({ name: "" }), CAPTURE);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("h3.t-48");
  });

  it("rejects an entry with no link, naming a.link-block-2", () => {
    const batch = parseAforePortfolio(entry({ href: "" }), CAPTURE);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("a.link-block-2");
  });

  it("rejects an entry with no description, naming p.t-16", () => {
    const batch = parseAforePortfolio(entry({ description: "" }), CAPTURE);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("p.t-16");
  });

  it("keeps an entry that states no location at all", () => {
    const batch = parseAforePortfolio(entry({ location: "" }), CAPTURE);

    expect(batch.rejections).toEqual([]);
    expect(batch.profiles[0]?.input.location).toBeUndefined();
    expect(batch.profiles[0]?.attribution.location).toBeNull();
  });

  it("decodes entities in a name and description written with them", () => {
    const batch = parseAforePortfolio(
      entry({
        name: "R&amp;D Co",
        description: "Tooling for &quot;R&amp;D&quot; teams.",
      }),
      CAPTURE,
    );

    expect(batch.rejections).toEqual([]);
    expect(batch.profiles[0]?.input.name).toBe("R&D Co");
    expect(batch.profiles[0]?.input.description).toBe(
      'Tooling for "R&D" teams.',
    );
  });
});
