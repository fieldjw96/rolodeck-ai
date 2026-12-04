import {
  parseProfileInput,
  type IngestRejection,
} from "../../db/profile-input";
import { decodeEntities } from "./entities";
import { plainVisibleText } from "./plain-visible-text";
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
 * and a real batch of entries — around forty of them, about a dozen of which the widget's own
 * `exited` filter token says have exited and so become rejections rather than Profiles, see
 * `STATUS_TOKENS` — not the client-rendered empty grid Alchemist's portfolio page ships.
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
 * `data-filter` attribute as an entry's real category, at no fixed position. It is kept out of
 * `CATEGORY_LABELS` so `sectorOf` can never return it as a Sector, and tracked here instead so
 * an entry stating one is rejected rather than mapped onto the vocabulary or silently kept — a
 * company AngelPad's own page says has exited is not an ordinary Company Profile. See
 * `statusTokenOf` and `parseEntry` below.
 */
const STATUS_TOKENS: ReadonlySet<string> = new Set(["exited"]);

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

/**
 * The write-up's own text, with its markup dropped — not merely flattened — through the shared
 * sanitiser: per Ticket #453, a write-up pasted as a whole HTML document (see the module
 * comment) is exactly the shape that can hide instruction text in a node a naive tag-strip
 * would still keep the text of.
 */
function textOf(html: string): string {
  return plainVisibleText(html);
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

type AngelPadEntryResult =
  | {
      readonly success: true;
      readonly profile: ScrapedProfile;
      readonly sectorOutcome: SectorRecordOutcome;
    }
  | { readonly success: false; readonly rejection: IngestRejection };

/**
 * A rejection stating that the Source itself says this company has exited, carrying the name the
 * Source gave it. The one kind of rejection ingest acts on rather than only counts, and the only
 * one this module decides for itself — every other rejection here comes back from
 * `parseProfileInput`. The company is archived if a Company Profile for it already exists, and
 * never inserted. See docs/adr/0031.
 */
function rejectedAsExited(
  field: string,
  reason: string,
  raw: unknown,
  name: string | undefined,
): AngelPadEntryResult {
  return {
    success: false,
    rejection: {
      field,
      reason,
      raw,
      ...(name === undefined ? {} : { exited: name }),
    },
  };
}

function statusTokenOf(filterAttribute: string): string | undefined {
  return filterAttribute.split(/\s+/).find((token) => STATUS_TOKENS.has(token));
}

function parseEntry(
  filterAttribute: string,
  rawName: string,
  descriptionHtml: string,
  capture: Capture,
): AngelPadEntryResult {
  const name = trimmed(decodeEntities(rawName));
  const statusToken = statusTokenOf(filterAttribute);

  // A Source's own statement that a company has exited is rejected rather than written,
  // whether or not the same `data-filter` also carries a mappable category: an exited company
  // is not an ordinary Company Profile, and `stage: "pre-seed"` below is never reached for one.
  if (statusToken !== undefined) {
    // AngelPad's own `exited` filter token. The name, as the page spelled it, goes on the
    // rejection so a company already in the Catalogue is archived. See docs/adr/0031.
    return rejectedAsExited(
      "status",
      `"${name ?? rawName}" states status "${statusToken}"`,
      filterAttribute,
      name,
    );
  }

  const category = sectorOf(filterAttribute);

  const sectorOutcome: SectorRecordOutcome =
    category !== undefined
      ? mapSector(category).fellThrough
        ? { kind: "fellThrough", raw: category }
        : { kind: "mapped" }
      : { kind: "mapped" };

  const input = parseProfileInput({
    name,
    description: trimmed(textOf(descriptionHtml)),
    // The filter attribute is free text; the column takes the controlled vocabulary, so it
    // is mapped here as every other Source does. See `lib/ingest/sector.ts`.
    sector: category !== undefined ? sectorFromRawText(category) : undefined,
    // Never stated by the page: AngelPad's own admission bar. See the module comment.
    stage: "pre-seed",
  });

  if (!input.success) {
    return { success: false, rejection: input.rejection };
  }

  const scraped = attribute(capture, "scraped");

  return {
    success: true,
    sectorOutcome,
    profile: {
      input: input.data,
      attribution: {
        name: scraped,
        description: scraped,
        sector: scraped,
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
