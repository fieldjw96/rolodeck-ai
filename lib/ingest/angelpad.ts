import {
  parseProfileInput,
  type IngestRejection,
} from "../../db/profile-input";
import { decodeEntities } from "./entities";
import {
  mapSector,
  sectorFromRawText,
  tallySectorFallthrough,
  type SectorFallthrough,
  type SectorRecordOutcome,
} from "./sector";
import {
  attribute,
  type Capture,
  type FieldProvenance,
  type ScrapedProfile,
} from "./scraped-profile";

/**
 * Parses AngelPad's own "Alumni Portfolio" page into validated `ProfileInput` records.
 *
 * Parsing only: nothing here fetches, and nothing here writes, which is what lets this be
 * tested offline against the capture in `db/fixtures/`. The page lists every alumnus AngelPad
 * has ever admitted, not one current batch, but admission to AngelPad happens at the same
 * point for all of them — which is what `stage: pre-seed` records here regardless of what a
 * company has gone on to become. See `south-park-commons.ts` for the same judgement made about
 * a differently-shaped page.
 *
 * Per CLAUDE.md, scraped data is hostile, and this page is a real example of it: each entry's
 * write-up was pasted into a WordPress portfolio widget as a whole HTML document, so it is
 * nested, unescaped, inside the page's own markup rather than written as page prose. The
 * pattern below reads through that rather than around it, and a page where it stops matching
 * fails with no records and one rejection saying so, rather than a handful of accidental
 * matches read from the wrong place.
 *
 * The page's own intro claims "over 150 companies in the portfolio"; what a plain fetch of it
 * actually server-renders is the widget's first page of results (an Isotope grid with an
 * admin-ajax.php pagination endpoint for the rest). That is still real, still parseable HTML
 * and a real batch of Profiles — around forty of them — not the client-rendered empty grid
 * Alchemist's portfolio page ships.
 */

export const ANGELPAD_SOURCE = "angelpad";

/**
 * The portfolio grid's own filter categories, read off the filter bar at the top of the page
 * and kept as a fixed table rather than parsed fresh from it: category labels are UI copy
 * ("Ads", "Gig Economy"), and an entry's `data-filter` attribute also carries values that are
 * not categories at all — an AngelPad batch code (`ap1f`), or `featured` — which this table
 * exists to tell apart from an actual sector. An entry whose filters match none of these, and
 * carry no status token either (see `STATUS_TOKENS` below), is rejected naming `sector`, the
 * same as a page that stopped stating one at all.
 */
const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  "ad-tech": "Ads",
  "big-data": "Data",
  "dev-tools": "Dev Tools",
  sharing: "Gig Economy",
  health: "Health",
  hr: "HR",
  marketing: "Marketing",
  marketplace: "Marketplace",
  mobilef: "Mobile",
  mobility: "Mobility",
  saasf: "SaaS",
};

/**
 * Filter tokens that state an exit status, not an industry. `exited` sits in the same
 * `data-filter` attribute as an entry's real category, at no fixed position, so it used to beat
 * a mappable category sitting beside it by being read off the table first. It is kept out of
 * `CATEGORY_LABELS` so `sectorOf` can never return it as a Sector, and tracked here instead so
 * an entry stating one — and nothing else — is still parsed. See `sectorForStatusOnly` below.
 */
const STATUS_TOKENS: ReadonlySet<string> = new Set(["exited"]);

function hasStatusToken(filterAttribute: string): boolean {
  return filterAttribute.split(/\s+/).some((token) => STATUS_TOKENS.has(token));
}

/**
 * One portfolio entry: its filter tags, its title link, and the nested document its write-up
 * was pasted into. Anchored on `gw-gopf-col-wrap" data-filter="` rather than a bare
 * `data-filter="`, because the filter *bar* above the grid carries its own `data-filter`
 * attributes (one category per span) that would otherwise be the nearest match for the first
 * entry on the page and misattribute its sector. `[\s\S]*?` between the filter tags and the
 * title is what lets this survive the image markup every entry carries between the two without
 * needing to model it; matched non-greedily and restarted after each match, an entry's own
 * filters are always the nearest ones before its own title.
 */
const ITEM_PATTERN =
  /gw-gopf-col-wrap" data-filter="([^"]*)"[\s\S]*?gw-gopf-post-title"><b><a[^>]*>([^<]*)<\/a><\/b>\s*<!DOCTYPE[^>]*><html><body[^>]*>([\s\S]*?)<\/body><\/html>/g;

/** A trimmed value, or undefined when there was nothing worth carrying. */
function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
}

/** Strips the write-up's own markup (`<br>`, `<b>`) down to the text it wraps. */
function textOf(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function sectorOf(filterAttribute: string): string | undefined {
  for (const token of filterAttribute.split(/\s+/)) {
    const label = CATEGORY_LABELS[token];
    if (label !== undefined) {
      return label;
    }
  }
  return undefined;
}

/**
 * An entry whose filters carry a status token (today only `exited`) and no category at all
 * still needs a sector: `other` is what `SECTOR_VALUES` carries for exactly this, the same
 * reasoning `yc-company-page.ts`'s `sectorForAbsentTag` applies to a page that states no
 * industry tag. The page did not state an industry here either — it stated that the company
 * exited — so the pipeline's choice of `other` is `enriched`, not `scraped`. See `parseEntry`.
 */
function sectorForStatusOnly(): "other" {
  return "other";
}

type AngelPadEntryResult =
  | {
      readonly success: true;
      readonly profile: ScrapedProfile;
      readonly sectorOutcome: SectorRecordOutcome;
    }
  | { readonly success: false; readonly rejection: IngestRejection };

function parseEntry(
  filterAttribute: string,
  rawName: string,
  descriptionHtml: string,
  capture: Capture,
): AngelPadEntryResult {
  const category = sectorOf(filterAttribute);
  const statusOnly = category === undefined && hasStatusToken(filterAttribute);

  // See `sectorForStatusOnly` for why an entry stating neither a category nor a status token
  // still computes an outcome here: it is discarded below, on the rejection `parseProfileInput`
  // produces for a candidate with no sector at all.
  const sectorOutcome: SectorRecordOutcome =
    category !== undefined
      ? mapSector(category).fellThrough
        ? { kind: "fellThrough", raw: category }
        : { kind: "mapped" }
      : statusOnly
        ? { kind: "absent" }
        : { kind: "mapped" };

  const input = parseProfileInput({
    name: trimmed(decodeEntities(rawName)),
    description: trimmed(textOf(descriptionHtml)),
    // The filter attribute is free text; the column takes the controlled vocabulary, so it
    // is mapped here as every other Source does. See `lib/ingest/sector.ts`. An entry stating
    // only a status token (see `STATUS_TOKENS`) is not left without a sector, either: see
    // `sectorForStatusOnly`.
    sector:
      category !== undefined
        ? sectorFromRawText(category)
        : statusOnly
          ? sectorForStatusOnly()
          : undefined,
    // Never stated by the page: AngelPad's own admission bar. See the module comment.
    stage: "pre-seed",
  });

  if (!input.success) {
    return { success: false, rejection: input.rejection };
  }

  const scraped = attribute(capture, "scraped");
  // The page stated a category and it was mapped onto the vocabulary: `scraped`. The page
  // stated only a status and the pipeline chose `other`: `enriched`. See `sectorForStatusOnly`.
  const sectorProvenance: FieldProvenance = statusOnly
    ? attribute(capture, "enriched")
    : scraped;

  return {
    success: true,
    sectorOutcome,
    profile: {
      input: input.data,
      attribution: {
        name: scraped,
        description: scraped,
        sector: sectorProvenance,
        // Derived from the fact of appearing on this page, not read off it. See above.
        stage: attribute(capture, "enriched"),
        // The page's own link is AngelPad's write-up of the company, not reliably the
        // company's own site — it is `http://Iterable.com` for one entry and
        // `https://angelpad.com/b/p/postmates/` for the next. Attributing either
        // indiscriminately as a company's website would misrecord it, so this Source
        // states none.
        website: null,
        // Never stated by AngelPad's own page.
        location: null,
        // This Source states no team and no company links, and must not guess at either.
        founders: null,
        links: null,
      },
    },
  };
}

export type AngelPadBatch = {
  readonly profiles: readonly ScrapedProfile[];
  readonly rejections: readonly IngestRejection[];
  readonly fallthrough: SectorFallthrough;
};

/**
 * Parses the whole "Alumni Portfolio" page: every entry the widget's markup carries, into a
 * Profile or a named rejection.
 *
 * Never throws. A page carrying no entries at all — the widget renamed, or the page stopped
 * being this layout entirely — is one rejection naming `gw-gopf-post-title` rather than a
 * batch that silently came back empty.
 */
export function parseAngelPadPortfolio(
  html: string,
  capture: Capture,
): AngelPadBatch {
  const profiles: ScrapedProfile[] = [];
  const rejections: IngestRejection[] = [];
  const sectorOutcomes: SectorRecordOutcome[] = [];

  ITEM_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ITEM_PATTERN.exec(html)) !== null) {
    const [, filterAttribute = "", rawName = "", descriptionHtml = ""] = match;
    const result = parseEntry(
      filterAttribute,
      rawName,
      descriptionHtml,
      capture,
    );

    if (result.success) {
      profiles.push(result.profile);
      sectorOutcomes.push(result.sectorOutcome);
    } else {
      rejections.push(result.rejection);
    }
  }

  const fallthrough = tallySectorFallthrough(sectorOutcomes);

  if (profiles.length === 0 && rejections.length === 0) {
    return {
      profiles,
      rejections: [
        {
          field: "gw-gopf-post-title",
          reason: "no portfolio entries found in the page",
          raw: html,
        },
      ],
      fallthrough,
    };
  }

  return { profiles, rejections, fallthrough };
}
