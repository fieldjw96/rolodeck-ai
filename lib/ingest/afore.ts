import {
  NOT_STATED_STAGE,
  parseProfileInput,
  type IngestRejection,
} from "../../db/profile-input";
import { decodeEntities } from "./entities";
import {
  attribute,
  type Capture,
  type ScrapedProfile,
} from "./scraped-profile";
import {
  mapSector,
  sectorFromRawText,
  tallySectorFallthrough,
  type SectorFallthrough,
  type SectorRecordOutcome,
} from "./sector";
import { stageFromRoundName } from "./stage";

/**
 * Parses Afore Capital's own "Portfolio" page into validated `ProfileInput` records.
 *
 * Parsing only: nothing here fetches, and nothing here writes, which is what lets this be
 * tested offline against the capture in `db/fixtures/`. The page's Finsweet CMS Load widget
 * paginates client-side, but the first hundred entries — every one Afore lists — are already
 * server-rendered in the markup a plain GET returns; see `scripts/ingest-accelerator-batches.ts`
 * for why no later page is ever requested.
 *
 * Per CLAUDE.md, scraped data is hostile: every field crosses `profileInputSchema` on the way
 * in, and a page that has changed shape is rejected by name rather than half-filled.
 */

export const AFORE_SOURCE = "afore";

/** One portfolio entry: `<a class="link-block-2 w-inline-block">`, body included. */
const ENTRY_PATTERN =
  /<a href="([^"]*)" target="_blank" class="link-block-2 w-inline-block">([\s\S]*?)<\/a>/g;

const NAME_PATTERN = /<h3 class="t-48">([^<]*)<\/h3>/;
const AQUIRE_TAG_PATTERN = /<h3 class="t-48 aquire_tag[^"]*">([^<]*)<\/h3>/;
const SECTOR_TAG_PATTERN = /<div fs-cmsfilter-field="tag"[^>]*>([^<]*)<\/div>/;
const DESCRIPTION_PATTERN = /<p class="t-16">([^<]*)<\/p>/;
const LOCATION_PATTERN =
  /<div class="[^"]*\btext-all-caps\b[^"]*">([^<]*)<\/div>/;
const STAGE_PATTERN =
  /<div class="portfolio__company-stage ([^"]+)"><div class="t-12">([^<]*)<\/div><\/div>/g;

/** The one `.portfolio__company-stage` slug that marks a company as having gone public. */
const IPO_SLUG = "ipo";

const CONDITION_INVISIBLE_CLASS = "w-condition-invisible";

/** A trimmed, entity-decoded value, or undefined when there was nothing worth carrying. */
function trimmedText(raw: string | undefined): string | undefined {
  const text = raw === undefined ? undefined : decodeEntities(raw).trim();
  return text === undefined || text.length === 0 ? undefined : text;
}

/**
 * The round named by the one `.portfolio__company-stage` element this entry shows — Webflow
 * renders all seven on every entry, six of them carrying `w-condition-invisible` and one
 * (the round Afore actually states) without it — or undefined when the entry states none, which
 * `w-condition-invisible` on all seven, true of every entry in the 30 Nov 2026 capture, means.
 */
function visibleStageOf(
  entryBody: string,
): { readonly slug: string; readonly text: string } | undefined {
  STAGE_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = STAGE_PATTERN.exec(entryBody)) !== null) {
    const [, classAttribute = "", text = ""] = match;
    const classes = classAttribute.split(/\s+/);

    if (!classes.includes(CONDITION_INVISIBLE_CLASS)) {
      return { slug: classes[0] ?? "", text };
    }
  }

  return undefined;
}

type AforeEntryResult =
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
): AforeEntryResult {
  return { success: false, rejection: { field, reason, raw } };
}

/**
 * A rejection stating that the Source itself says this company has exited, carrying the name the
 * Source gave it. Separate from `rejected` above so the one kind of rejection ingest acts on
 * rather than only counts is written out by name at each place it is decided. The company is
 * archived if a Company Profile for it already exists, and never inserted. See docs/adr/0031.
 */
function rejectedAsExited(
  field: string,
  reason: string,
  raw: unknown,
  name: string | undefined,
): AforeEntryResult {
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

function parseEntry(
  entryHref: string,
  entryBody: string,
  capture: Capture,
): AforeEntryResult {
  // The name is read first now, and still not *checked* first: the two exit rejections below
  // come before "missing company name", exactly as they did before, so which rejection an entry
  // with neither gets is unchanged. What the name is needed for up here is the rejection itself
  // — a company already in the Catalogue is archived by the name its Source states, and an entry
  // that states an exit for a company it does not name is left alone because nothing could look
  // it up. See docs/adr/0031.
  const name = trimmedText(NAME_PATTERN.exec(entryBody)?.[1]);

  // A Source's own statement that a company has exited is rejected rather than written, whether
  // the exit was an acquisition (`.aquire_tag` carries the acquirer's name) or an IPO (the one
  // visible `.portfolio__company-stage` is `ipo`) — neither is an ordinary Company Profile, and
  // this is checked before any other field so an acquired or public company never reaches
  // `stage: not-stated` below.
  const aquireTagText = trimmedText(AQUIRE_TAG_PATTERN.exec(entryBody)?.[1]);
  if (aquireTagText !== undefined) {
    return rejectedAsExited("aquire_tag", aquireTagText, entryBody, name);
  }

  const visibleStage = visibleStageOf(entryBody);
  if (visibleStage?.slug === IPO_SLUG) {
    const text = trimmedText(visibleStage.text) ?? visibleStage.text;
    return rejectedAsExited("aquire_tag", text, entryBody, name);
  }

  if (name === undefined) {
    return rejected("h3.t-48", "missing company name", entryBody);
  }

  const website = trimmedText(entryHref);
  if (website === undefined) {
    return rejected("a.link-block-2", `"${name}" has no link`, entryBody);
  }

  const description = trimmedText(DESCRIPTION_PATTERN.exec(entryBody)?.[1]);
  if (description === undefined) {
    return rejected("p.t-16", `"${name}" has no description`, entryBody);
  }

  const location = trimmedText(LOCATION_PATTERN.exec(entryBody)?.[1]);

  // The page's own tag is free text; the column takes the controlled vocabulary, so it is
  // mapped here the same way every other Source maps its own raw text. A blank tag (Afore
  // states one for every entry in the capture, but it is sometimes empty) maps to `other` the
  // same way an unrecognised one does: `sectorFromRawText` treats "stated nothing" and "stated
  // something this table does not cover" as the one case, unmapped. See `lib/ingest/sector.ts`.
  const rawTag = trimmedText(SECTOR_TAG_PATTERN.exec(entryBody)?.[1]) ?? "";
  const sectorOutcome: SectorRecordOutcome = mapSector(rawTag).fellThrough
    ? { kind: "fellThrough", raw: rawTag }
    : { kind: "mapped" };
  const sector = sectorFromRawText(rawTag);

  const stage =
    visibleStage === undefined
      ? NOT_STATED_STAGE
      : (stageFromRoundName(visibleStage.text) ?? NOT_STATED_STAGE);

  const input = parseProfileInput({
    name,
    description,
    sector,
    stage,
    website,
    location,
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
        // A round the page itself names is `scraped`; `not-stated`, like every Source that can
        // derive no stage, is `enriched`. See docs/adr/0009 and docs/adr/0015.
        stage:
          stage === NOT_STATED_STAGE ? attribute(capture, "enriched") : scraped,
        website: scraped,
        location: input.data.location === undefined ? null : scraped,
        // This Source states no team and no company links, and must not guess at either.
        founders: null,
        links: null,
      },
    },
  };
}

export type AforeBatch = {
  readonly profiles: readonly ScrapedProfile[];
  readonly rejections: readonly IngestRejection[];
  readonly fallthrough: SectorFallthrough;
};

/**
 * Parses the whole "Portfolio" page: every `a.link-block-2` entry inside `.portfolio__list`
 * into a Profile or a named rejection.
 *
 * Never throws. A page carrying no entries at all — the widget renamed, or the page stopped
 * being this layout entirely — is one rejection naming `link-block-2` rather than a batch that
 * silently came back empty.
 */
export function parseAforePortfolio(
  html: string,
  capture: Capture,
): AforeBatch {
  const profiles: ScrapedProfile[] = [];
  const rejections: IngestRejection[] = [];
  const sectorOutcomes: SectorRecordOutcome[] = [];

  ENTRY_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ENTRY_PATTERN.exec(html)) !== null) {
    const [, entryHref = "", entryBody = ""] = match;
    const result = parseEntry(entryHref, entryBody, capture);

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
          field: "link-block-2",
          reason: "no portfolio entries found in the page",
          raw: html,
        },
      ],
      fallthrough,
    };
  }

  return { profiles, rejections, fallthrough };
}
