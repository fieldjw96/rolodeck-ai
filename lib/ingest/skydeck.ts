import {
  NOT_STATED_STAGE,
  parseProfileInput,
  type IngestRejection,
} from "../../db/profile-input";
import { decodeEntities } from "./entities";
import { plainVisibleText } from "./plain-visible-text";
import {
  attribute,
  type Capture,
  type ScrapedProfile,
} from "./scraped-profile";
import {
  sectorFromTags,
  tallySectorFallthrough,
  type SectorFallthrough,
  type SectorRecordOutcome,
} from "./sector";

/**
 * Parses one Berkeley SkyDeck batch page — `skydeck.berkeley.edu/batch16/` through `/batch22/`
 * — into validated `ProfileInput` records.
 *
 * Parsing only: nothing here fetches, and nothing here writes, which is what lets this be
 * tested offline against the captures in `db/fixtures/`. Each batch page server-renders every
 * company in its own Demo Day as a `.connect_item`, pasted in from a spreadsheet — the
 * `demo_day_item_heading`, `demo_day_item_country` and description text all carry stray
 * `<span data-sheets-*>` wrapping from that paste, which is why every text field here reads
 * through `plainVisibleText` rather than a bare tag strip.
 *
 * Per CLAUDE.md, scraped data is hostile: every field crosses `profileInputSchema` on the way
 * in, and a page that has changed shape is rejected by name rather than half-filled.
 */

export const SKYDECK_SOURCE = "berkeley-skydeck";

/** Each `.connect_item` entry's own opening tag, which `splitEntries` below finds and slices on. */
const ITEM_START_PATTERN = /<div class="connect_item\b/g;

/** The one `a.demo_day_button_item` whose own text is `WEBSITE`, not the sibling `CONTACT` one. */
const WEBSITE_PATTERN =
  /<a\s[^>]*href="([^"]*)"[^>]*class="qbutton\s+center default demo_day_button_item"[^>]*>\s*WEBSITE\s*<\/a>/;

const HEADING_PATTERN =
  /demo_day_item_heading">\s*<div class="wpb_wrapper">\s*<h6>([\s\S]*?)<\/h6>/;

const COUNTRY_PATTERN =
  /demo_day_item_country">\s*<div class="wpb_wrapper">\s*<p>([\s\S]*?)<\/p>/;

const DESCRIPTION_PATTERN = /content-show-more hideContent">([\s\S]*?)<\/div>/;

/** The en dash the page itself writes (`&#8211;`, decoded), or a plain hyphen. */
const DASH_PATTERN = /[–-]/;

/** A trimmed value, or undefined when there was nothing worth carrying. */
function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
}

type SkyDeckEntryResult =
  | {
      readonly success: true;
      readonly profile: ScrapedProfile;
      readonly sectorOutcome: SectorRecordOutcome;
    }
  | { readonly success: false; readonly rejection: IngestRejection };

function rejected(
  field: string,
  reason: string,
  raw: unknown,
): SkyDeckEntryResult {
  return { success: false, rejection: { field, reason, raw } };
}

/**
 * Parses one `.connect_item` entry's own markup, from its own opening `<div>` up to (but not
 * including) the next entry's.
 *
 * Never throws: an entry missing its name, its website link or its description is a rejection
 * naming that element, so one bad entry cannot abort a whole batch page.
 */
function parseEntry(entryHtml: string, capture: Capture): SkyDeckEntryResult {
  const name = trimmed(
    plainVisibleText(HEADING_PATTERN.exec(entryHtml)?.[1] ?? ""),
  );
  if (name === undefined) {
    return rejected(
      "demo_day_item_heading h6",
      "missing company name",
      entryHtml,
    );
  }

  const website = trimmed(
    decodeEntities(WEBSITE_PATTERN.exec(entryHtml)?.[1] ?? ""),
  );
  if (website === undefined) {
    return rejected(
      "a.demo_day_button_item",
      `"${name}" has no WEBSITE link`,
      entryHtml,
    );
  }

  const description = trimmed(
    plainVisibleText(DESCRIPTION_PATTERN.exec(entryHtml)?.[1] ?? ""),
  );
  if (description === undefined) {
    return rejected(
      ".content-show-more",
      `"${name}" has no description`,
      entryHtml,
    );
  }

  // `.demo_day_item_country` states a country or countries and, after a dash, a sector — never
  // a city (see docs/adr/0034 and the module comment on `location`, which this never reads).
  // A line with no dash at all is country-only: the sector is absent, not the country name
  // itself fed to the table (which would map "USA" or "USA/Canada" as if they were labels).
  // Where the label itself is a slash-separated list, `sectorFromTags` takes the first part that
  // maps, the same rule #392 reads YC's own tags by; see `lib/ingest/sector.ts`.
  const countryText = plainVisibleText(
    COUNTRY_PATTERN.exec(entryHtml)?.[1] ?? "",
  );
  const dashAt = countryText.search(DASH_PATTERN);
  const rawSector = dashAt === -1 ? "" : countryText.slice(dashAt + 1).trim();

  const { sector, outcome: sectorOutcome } = sectorFromTags(
    rawSector.split("/"),
  );

  const input = parseProfileInput({
    name,
    description,
    sector,
    // Every entry: ADR 0015. `series-a-badge` and `series-b-badge` carry no visible text saying
    // what they mean, so they are never read as a stage. See the module comment on `stage`.
    stage: NOT_STATED_STAGE,
    website,
    // No `location`: see the module comment. The page states only a country, sometimes several,
    // never a city, and inventing one from that would be exactly what docs/adr/0002 forbids.
  });

  if (!input.success) {
    return { success: false, rejection: input.rejection };
  }

  const scraped = attribute(capture, "scraped");
  const enriched = attribute(capture, "enriched");

  return {
    success: true,
    sectorOutcome,
    profile: {
      input: input.data,
      attribution: {
        name: scraped,
        description: scraped,
        // The page stated a sector label, however it was mapped: `scraped`. The page stated
        // none at all: `enriched`, same reasoning as `stage` below and as `yc-company-page.ts`.
        sector: sectorOutcome.kind === "absent" ? enriched : scraped,
        // Never stated by the page: ADR 0015.
        stage: enriched,
        website: scraped,
        // Never read: see above.
        location: null,
        // This Source states no team and no company links, and must not guess at either.
        founders: null,
        links: null,
      },
    },
  };
}

/**
 * One chunk per `.connect_item`, each running from its own opening tag up to (but not
 * including) the next one's, or the end of the page for the last. Not `html.split` on a
 * lookahead: that drops the split entirely when the first match sits at index 0, which a page
 * consisting of nothing but entries — every fixture tested against synthetic markup — does.
 */
function splitEntries(html: string): readonly string[] {
  const starts = [...html.matchAll(ITEM_START_PATTERN)].map(
    (match) => match.index,
  );

  return starts.map((start, i) => html.slice(start, starts[i + 1]));
}

export type SkyDeckBatch = {
  readonly profiles: readonly ScrapedProfile[];
  readonly rejections: readonly IngestRejection[];
  readonly fallthrough: SectorFallthrough;
};

/**
 * Parses a whole batch page: every `.connect_item` into a Profile or a named rejection.
 *
 * Never throws. A page carrying no entries at all — the page renamed the class, or stopped
 * being this layout entirely — is one rejection naming `connect_item` rather than a batch that
 * silently came back empty.
 */
export function parseSkyDeckBatch(
  html: string,
  capture: Capture,
): SkyDeckBatch {
  const entries = splitEntries(html);

  if (entries.length === 0) {
    return {
      profiles: [],
      rejections: [
        {
          field: "connect_item",
          reason: "no .connect_item entries found in the page",
          raw: html,
        },
      ],
      fallthrough: tallySectorFallthrough([]),
    };
  }

  const profiles: ScrapedProfile[] = [];
  const rejections: IngestRejection[] = [];
  const sectorOutcomes: SectorRecordOutcome[] = [];

  for (const entry of entries) {
    const result = parseEntry(entry, capture);

    if (result.success) {
      profiles.push(result.profile);
      sectorOutcomes.push(result.sectorOutcome);
    } else {
      rejections.push(result.rejection);
    }
  }

  return {
    profiles,
    rejections,
    fallthrough: tallySectorFallthrough(sectorOutcomes),
  };
}
