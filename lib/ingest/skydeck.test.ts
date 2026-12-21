// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";

import { profileInputSchema } from "../../db/profile-input";
import {
  readAcceleratorFixture,
  type AcceleratorFixture,
} from "../testing/fixtures";
import { SKYDECK_SOURCE, parseSkyDeckBatch } from "./skydeck";
import { toProfileProvenance } from "./scraped-profile";

/**
 * `db/fixtures/skydeck-batch16.html` through `skydeck-batch22.html` were captured with `curl`
 * from the URLs their `.meta.json` siblings record, and are committed byte-for-byte. They are
 * Berkeley SkyDeck's own batch pages, allowed by its `robots.txt` (`Disallow: /wp-admin/` only)
 * for every client — see the pull request description.
 */
const BATCH_NUMBERS = [16, 17, 18, 19, 20, 21, 22] as const;

/** The company count each batch page stated as of the 12 Dec 2026 count in the Ticket. */
const ENTRY_COUNTS: Readonly<Record<(typeof BATCH_NUMBERS)[number], number>> = {
  16: 24,
  17: 21,
  18: 19,
  19: 22,
  20: 19,
  21: 17,
  22: 18,
};

const fixtures = new Map<number, AcceleratorFixture>();

beforeAll(async () => {
  for (const n of BATCH_NUMBERS) {
    fixtures.set(n, await readAcceleratorFixture(`skydeck-batch${n}`));
  }
});

/** Counted off the same class `parseSkyDeckBatch` splits on, not off its own output. */
function connectItemCount(html: string): number {
  return [...html.matchAll(/<div class="connect_item\b/g)].length;
}

describe("parseSkyDeckBatch, against every captured batch page", () => {
  it.each(BATCH_NUMBERS)(
    "batch %d: accounts for every .connect_item as a Profile or a rejection, with none invented",
    (n) => {
      const fixture = fixtures.get(n)!;
      const batch = parseSkyDeckBatch(fixture.html, fixture.capture);

      expect(connectItemCount(fixture.html)).toBe(ENTRY_COUNTS[n]);
      expect(batch.profiles.length + batch.rejections.length).toBe(
        ENTRY_COUNTS[n],
      );

      for (const profile of batch.profiles) {
        expect(profileInputSchema.safeParse(profile.input).success).toBe(true);
      }
    },
  );

  it("never invents a location: every Profile across every batch leaves it absent", () => {
    for (const n of BATCH_NUMBERS) {
      const { profiles } = parseSkyDeckBatch(
        fixtures.get(n)!.html,
        fixtures.get(n)!.capture,
      );

      expect(profiles.length).toBeGreaterThan(0);
      for (const profile of profiles) {
        expect(profile.input.location).toBeUndefined();
        expect(profile.attribution.location).toBeNull();
      }
    }
  });

  it("records every accepted Profile's stage as not-stated, attributed enriched — series-a-badge and series-b-badge are never read", () => {
    for (const n of BATCH_NUMBERS) {
      const { profiles } = parseSkyDeckBatch(
        fixtures.get(n)!.html,
        fixtures.get(n)!.capture,
      );

      for (const profile of profiles) {
        expect(profile.input.stage).toBe("not-stated");
        expect(profile.attribution.stage.provenance).toBe("enriched");
      }
    }
  });

  it("reads name, website, description and sector off known entries, stripping the pasted-spreadsheet markup", () => {
    const batch16 = parseSkyDeckBatch(
      fixtures.get(16)!.html,
      fixtures.get(16)!.capture,
    );

    // Converse Health's own `<h6>` wraps its name in a `<span data-sheets-value="...Therapeutics...">`
    // left over from a spreadsheet paste; the visible text is "Converse Health", not the sheet's
    // own undo metadata.
    const converseHealth = batch16.profiles.find(
      (profile) => profile.input.name === "Converse Health",
    );
    expect(converseHealth?.input.website).toBe("https://www.converse.health");
    expect(converseHealth?.input.description).toContain("patient navigator");
    expect(converseHealth?.input.sector).toBe("health-bio");

    // El Dorado's own country line pastes "FinTech" as `Fin<span>Tech</span>`, which
    // `plainVisibleText` reads as two words at that tag boundary — see `lib/ingest/sector.ts`'s
    // own `"fin tech"` entry.
    const elDorado = batch16.profiles.find(
      (profile) => profile.input.name === "El Dorado",
    );
    expect(elDorado?.input.sector).toBe("fintech");

    const batch19 = parseSkyDeckBatch(
      fixtures.get(19)!.html,
      fixtures.get(19)!.capture,
    );
    // Rhea’s Factory: &#8217; decoded in the name and the description both.
    const rheasFactory = batch19.profiles.find((profile) =>
      profile.input.name.startsWith("Rhea"),
    );
    expect(rheasFactory?.input.name).toBe("Rhea’s Factory");
    expect(rheasFactory?.input.description).toContain("Rhea’s Factory");
  });

  it("takes the first slash-separated part that maps, the same rule YC's own tags are read by", () => {
    const batch16 = parseSkyDeckBatch(
      fixtures.get(16)!.html,
      fixtures.get(16)!.capture,
    );

    // Oso Semiconductor states "USA – Chip/Hardware": neither "chip" alone nor the full label is
    // in the table, but "hardware" is, and `sectorFromTags` walks every part rather than only
    // the first.
    const osoSemiconductor = batch16.profiles.find(
      (profile) => profile.input.name === "Oso Semiconductor",
    );
    expect(osoSemiconductor?.input.sector).toBe("hardware-robotics");
  });

  it("maps every sector label in the fixtures to a real Sector, except the three named deliberate", () => {
    const deliberatelyOther = new Set([
      // Crypto/Blockchain (Blocq, batch18): crypto is deliberately unmapped repo-wide.
      "Blocq",
      // B2C (April, batch20): B2C is deliberately unmapped repo-wide, the same as speedrun's.
      "April",
      // "BioTech, AI/ML" (NeuroAge Therapeutics, batch17): a comma inside what would otherwise
      // be a slash-separated list, which `sectorFromTags` only ever splits on `/`.
      "NeuroAge Therapeutics",
      // Software/Deep Tech (Matta, batch16) and DeepTech (Algorized, batch17): "deep tech" and
      // its spelling without a space are both the existing deliberate `other` in
      // `lib/ingest/sector.ts`, not a second gap — `sectorFromTags` falls back to the second
      // part of Matta's own slash-separated label for the same reason.
      "Matta",
      "Algorized",
    ]);

    for (const n of BATCH_NUMBERS) {
      const { profiles } = parseSkyDeckBatch(
        fixtures.get(n)!.html,
        fixtures.get(n)!.capture,
      );

      for (const profile of profiles) {
        if (profile.input.sector === "other") {
          expect(deliberatelyOther).toContain(profile.input.name);
        }
      }
    }
  });

  it("tallies the fixtures' own fallthrough exactly: Crypto, B2C and the one comma-joined label", () => {
    const unmapped = new Map<string, number>();

    for (const n of BATCH_NUMBERS) {
      const { fallthrough } = parseSkyDeckBatch(
        fixtures.get(n)!.html,
        fixtures.get(n)!.capture,
      );

      for (const [raw, count] of fallthrough.unmapped) {
        unmapped.set(raw, (unmapped.get(raw) ?? 0) + count);
      }
    }

    expect(unmapped).toEqual(
      new Map([
        ["crypto", 1],
        ["b2c", 1],
        ["biotech, ai", 1],
      ]),
    );
  });

  it("attributes name, description, sector and website to the page, and a not-stated stage to our own rule", () => {
    const { profiles } = parseSkyDeckBatch(
      fixtures.get(16)!.html,
      fixtures.get(16)!.capture,
    );
    const first = profiles[0]!;

    expect(first.attribution.name).toEqual({
      ...fixtures.get(16)!.capture,
      provenance: "scraped",
    });
    expect(first.attribution.website).toEqual({
      ...fixtures.get(16)!.capture,
      provenance: "scraped",
    });
    expect(first.attribution.stage).toEqual({
      ...fixtures.get(16)!.capture,
      provenance: "enriched",
    });
  });

  it("narrows to the shape the profiles column takes", () => {
    const { profiles } = parseSkyDeckBatch(
      fixtures.get(16)!.html,
      fixtures.get(16)!.capture,
    );

    expect(toProfileProvenance(profiles[0]!.attribution)).toEqual({
      name: "scraped",
      description: "scraped",
      sector: "scraped",
      stage: "enriched",
      website: "scraped",
      location: null,
      founders: null,
      links: null,
    });
  });
});

describe("the Source slug", () => {
  it("is a lowercase slug persistProfiles will accept", () => {
    expect(SKYDECK_SOURCE).toBe("berkeley-skydeck");
    expect(SKYDECK_SOURCE).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });
});

describe("parseSkyDeckBatch, against pages that have changed shape", () => {
  const CAPTURE = {
    sourceUrl: "https://skydeck.berkeley.edu/batch23/",
    capturedAt: "2026-12-18",
  } as const;

  const entry = ({
    name = "Sprocket",
    website = "https://example.com/",
    description = "A sprocket company.",
    country = "USA - Developer Tools",
    omitCountry = false,
    omitWebsite = false,
    badge = "",
  }: {
    name?: string;
    website?: string;
    description?: string;
    country?: string;
    omitCountry?: boolean;
    omitWebsite?: boolean;
    badge?: string;
  } = {}): string =>
    `<div class="connect_item connect-item-with-badge ${badge} wpb_column vc_column_container vc_col-sm-4 vc_col-has-fill"><div class="vc_column-inner"><div class="wpb_wrapper">` +
    `<a  itemprop="url" href="mailto:hi@example.com" target="_blank" class="qbutton  center default demo_day_button_item" style="color: #000000; background-color: #ffb700;">CONTACT</a>` +
    (omitWebsite
      ? ""
      : `<a  itemprop="url" href="${website}" target="_blank" class="qbutton  center default demo_day_button_item" style="color: #000000; background-color: #00b0da;">WEBSITE</a>`) +
    `	<div class="wpb_text_column wpb_content_element  demo_day_item_heading">\n\t\t<div class="wpb_wrapper">\n\t\t\t<h6>${name}</h6>\n\n\t\t</div> \n\t</div> ` +
    (omitCountry
      ? ""
      : `	<div class="wpb_text_column wpb_content_element  demo_day_item_country">\n\t\t<div class="wpb_wrapper">\n\t\t\t<p>${country}</p>\n\n\t\t</div> \n\t</div>           `) +
    `        <div class="show-more-container demo_day_show_more demo_day">\n                        <div class="content-show-more hideContent">\n                ${description}            </div>\n            <div class="show-more">\n                <span href="#">click to read more</span>\n            </div>\n        </div>  ` +
    `</div></div></div>`;

  it("rejects a page carrying no .connect_item entries at all, naming connect_item", () => {
    const batch = parseSkyDeckBatch(
      "<html><body>Not found</body></html>",
      CAPTURE,
    );

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("connect_item");
  });

  it("rejects an entry with no name, naming demo_day_item_heading h6", () => {
    const batch = parseSkyDeckBatch(entry({ name: "" }), CAPTURE);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("demo_day_item_heading h6");
  });

  it("rejects an entry with no WEBSITE link, naming a.demo_day_button_item", () => {
    const batch = parseSkyDeckBatch(entry({ omitWebsite: true }), CAPTURE);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe("a.demo_day_button_item");
  });

  it("rejects an entry with no description, naming .content-show-more", () => {
    const batch = parseSkyDeckBatch(entry({ description: "" }), CAPTURE);

    expect(batch.profiles).toEqual([]);
    expect(batch.rejections).toHaveLength(1);
    expect(batch.rejections[0]?.field).toBe(".content-show-more");
  });

  it("keeps an entry whose country states no sector at all, given other and attributed enriched", () => {
    const batch = parseSkyDeckBatch(entry({ omitCountry: true }), CAPTURE);

    expect(batch.rejections).toEqual([]);
    expect(batch.profiles[0]?.input.sector).toBe("other");
    expect(batch.profiles[0]?.attribution.sector.provenance).toBe("enriched");
  });

  it("treats a dash-less country line as no sector, not as a sector label named after the country", () => {
    // "USA" and "USA/Canada" are countries the page states without a sector. Feeding either
    // into `sectorFromTags` would treat the country (or its slash-split parts) as industry
    // labels; the dash is what separates the two halves of the line.
    for (const country of ["USA", "USA/Canada", "Turkey"] as const) {
      const batch = parseSkyDeckBatch(entry({ country }), CAPTURE);

      expect(batch.rejections).toEqual([]);
      expect(batch.profiles[0]?.input.sector).toBe("other");
      expect(batch.profiles[0]?.attribution.sector.provenance).toBe("enriched");
      expect(batch.fallthrough.absent).toBe(1);
      expect(batch.fallthrough.unmapped.size).toBe(0);
    }
  });

  it("maps a slash-separated sector label, taking the first part the table covers", () => {
    const batch = parseSkyDeckBatch(
      entry({ country: "USA/UK – BioTech/MedTech" }),
      CAPTURE,
    );

    expect(batch.rejections).toEqual([]);
    expect(batch.profiles[0]?.input.sector).toBe("health-bio");
    expect(batch.profiles[0]?.attribution.sector.provenance).toBe("scraped");
  });

  it("never reads series-a-badge or series-b-badge as a stage", () => {
    const batch = parseSkyDeckBatch(
      entry({ badge: "series-a-badge" }),
      CAPTURE,
    );

    expect(batch.rejections).toEqual([]);
    expect(batch.profiles[0]?.input.stage).toBe("not-stated");
  });

  it("decodes entities in a name and description written with them", () => {
    const batch = parseSkyDeckBatch(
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
