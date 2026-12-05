import {
  parseProfileInput,
  type IngestRejection,
} from "../../db/profile-input";
import { NOT_STATED_STAGE } from "../../db/not-stated-stage";
import { decodeEntities } from "./entities";
import { plainVisibleText } from "./plain-visible-text";
import {
  mapSector,
  sectorFromRawText,
  tallySectorFallthrough,
  type SectorFallthrough,
  type SectorRecordOutcome,
} from "./sector";
import { stageFromRoundName } from "./stage";
import {
  attribute,
  type Capture,
  type ScrapedProfile,
} from "./scraped-profile";

/**
 * Parses Pear VC's own "Companies" page into validated `ProfileInput` records.
 *
 * Parsing only: nothing here fetches, and nothing here writes, which is what lets this be
 * tested offline against the capture in `db/fixtures/`. Unlike AngelPad and South Park
 * Commons, which admit a company at one fixed point and so can only ever record
 * `stage: "pre-seed"`, Pear's own page states the round it entered at *and* every later round
 * — a company's `.stages-area` lists "Pre-seed" and "Seed" side by side when Pear came in at
 * the first and the company has since raised the second. The most advanced round named is what
 * this records, through `stageFromRoundName` (`lib/ingest/stage.ts`), with `scraped`
 * provenance: this is a fact Pear's own page states, not one this pipeline derived. See
 * docs/adr/0009.
 *
 * Per CLAUDE.md, scraped data is hostile, and this page is a real example of it in two ways
 * worth naming:
 *
 * - Every `div.companies-all-box` carries the company's name twice — once in `.left-area`,
 *   once repeated at the top of `.center-area` — which is why the Acceptance Criteria asks for
 *   the box's *first* `<h5>` rather than either one by selector alone.
 * - The page's responsive layout repeats six companies (Branch, Cardless, Counsel, DoorDash,
 *   Federato, Guardant Health) a second time, inside a `.vertical-area.d-none` block hidden by
 *   CSS rather than omitted from the markup. Each of those six has already exited the
 *   portfolio or lists no real website, which is this page's own tell: the stretched-link
 *   `href` on that second copy is a bare `#` rather than a URL, so it is rejected as every
 *   other box with no stated website is, by `profileInputSchema` itself, not by any rule
 *   specific to this block.
 */

export const PEAR_SOURCE = "pear";

const BOX_OPEN_TAG = '<div class="companies-all-box">';

/** The tokens Pear's own `.stages-area` uses to say a company has left the portfolio. */
const EXIT_TOKENS: readonly string[] = ["Acquired", "IPO"];

/** A trimmed value, or undefined when there was nothing worth carrying. */
function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
}

type PearEntryResult =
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
): PearEntryResult {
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
): PearEntryResult {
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

/**
 * Parses one `div.companies-all-box`'s own markup, already sliced out of the page by
 * `parsePearPortfolio` below.
 *
 * Never throws: a box missing its name, its description or its link is rejected naming that
 * element, so one changed box cannot abort the other 228.
 */
function parseBox(boxHtml: string, capture: Capture): PearEntryResult {
  const nameMatch = /<h5>([^<]*)<\/h5>/.exec(boxHtml);
  if (nameMatch === null) {
    return rejected("h5", "no <h5> name found in the box", boxHtml);
  }
  const name = trimmed(decodeEntities(nameMatch[1] ?? ""));

  const descriptionMatch = /<p>([\s\S]*?)<\/p>/.exec(boxHtml);
  if (descriptionMatch === null) {
    return rejected(
      "p",
      `"${name ?? "an entry"}" has no description paragraph`,
      boxHtml,
    );
  }
  // Dropped through the shared sanitiser, not just flattened: a box's write-up is pasted HTML
  // and per Ticket #453 may hide instruction text in it that a naive tag-strip would keep.
  const description = trimmed(plainVisibleText(descriptionMatch[1] ?? ""));

  const linkMatch = /<a href="([^"]*)" class="stretched-link"/.exec(boxHtml);
  if (linkMatch === null) {
    return rejected(
      "stretched-link",
      `"${name ?? "an entry"}" has no stretched-link`,
      boxHtml,
    );
  }
  // The only fragment this page's own markup ever appends, so stripping it by name rather than
  // every fragment is deliberate: a company whose real website states its own `#section` is
  // not ours to mangle.
  const website = linkMatch[1]?.replace(/#new_tab$/, "") ?? "";

  const stagesAreaMatch = /<div class="stages-area">([\s\S]*?)<\/div>/.exec(
    boxHtml,
  );
  const stagesHtml = stagesAreaMatch?.[1] ?? "";

  const exitToken = EXIT_TOKENS.find((token) => stagesHtml.includes(token));
  if (exitToken !== undefined) {
    // Pear's own statement that this company has exited. The name, where the box stated one,
    // goes on the rejection so a company already in the Catalogue is archived. See
    // docs/adr/0031.
    return rejectedAsExited(
      "stages-area",
      `"${name ?? "an entry"}" states ${exitToken}`,
      stagesHtml,
      name,
    );
  }

  // The most advanced round the page names wins; see the module comment and docs/adr/0009.
  // `stageFromRoundName` reads straight through the surrounding `<a>` tags, the same way
  // `ROUND_PATTERN` already reads through a Form D filing's own markup-free prose.
  const statedRound = stageFromRoundName(stagesHtml);
  const stage = statedRound ?? NOT_STATED_STAGE;

  const tagsAreaMatch = /<div class="tags-area">([\s\S]*?)<\/div>/.exec(
    boxHtml,
  );
  const firstTagMatch =
    tagsAreaMatch === null
      ? null
      : /<a[^>]*>([^<]*)<\/a>/.exec(tagsAreaMatch[1] ?? "");
  const rawSector = trimmed(
    firstTagMatch === null ? undefined : decodeEntities(firstTagMatch[1] ?? ""),
  );

  const sectorOutcome: SectorRecordOutcome | undefined =
    rawSector === undefined
      ? undefined
      : mapSector(rawSector).fellThrough
        ? { kind: "fellThrough", raw: rawSector }
        : { kind: "mapped" };

  const input = parseProfileInput({
    name,
    description,
    // The page states a free-text tag; the column takes the controlled vocabulary, so it is
    // mapped here the same way every other Source maps its own raw text. See
    // `lib/ingest/sector.ts`. A box with no tag at all leaves this undefined, which
    // `profileInputSchema` itself rejects naming `sector` — this Source has no fallback of its
    // own for that case.
    sector: rawSector === undefined ? undefined : sectorFromRawText(rawSector),
    stage,
    website,
  });

  if (!input.success) {
    return { success: false, rejection: input.rejection };
  }

  return {
    success: true,
    // A successful record always carries a stated tag: see the comment above.
    sectorOutcome: sectorOutcome!,
    profile: {
      input: input.data,
      attribution: {
        name: attribute(capture, "scraped"),
        description: attribute(capture, "scraped"),
        sector: attribute(capture, "scraped"),
        // `scraped` when the page actually named a round, `enriched` when it named none and
        // this fell back to `not-stated` — the pipeline's own conclusion, not the page's. See
        // the module comment in `lib/ingest/stage.ts` and docs/adr/0015.
        stage: attribute(
          capture,
          statedRound !== undefined ? "scraped" : "enriched",
        ),
        website: attribute(capture, "scraped"),
        // The page states no location for any company. See docs/adr/0002 on not inventing
        // what a Source never said.
        location: null,
        // This Source states no team and no company links, and must not guess at either.
        founders: null,
        links: null,
      },
    },
  };
}

export type PearBatch = {
  readonly profiles: readonly ScrapedProfile[];
  readonly rejections: readonly IngestRejection[];
  readonly fallthrough: SectorFallthrough;
};

/**
 * Parses the whole "Companies" page: every `div.companies-all-box` the page carries, into a
 * Profile or a named rejection.
 *
 * Never throws. A page carrying no boxes at all — the page renamed its grid entirely — is one
 * rejection naming `companies-all-box` rather than a batch that silently came back empty.
 *
 * Each box is sliced from the page between its own opening tag and the next box's (or the end
 * of the document for the last one), rather than matched by a single pattern that requires
 * every inner element to be present: that is what lets a box missing its name, its
 * description or its link still be counted, as a rejection naming the missing element, instead
 * of vanishing from the count entirely.
 */
export function parsePearPortfolio(html: string, capture: Capture): PearBatch {
  const starts: number[] = [];
  let searchFrom = 0;
  for (;;) {
    const index = html.indexOf(BOX_OPEN_TAG, searchFrom);
    if (index === -1) {
      break;
    }
    starts.push(index);
    searchFrom = index + BOX_OPEN_TAG.length;
  }

  if (starts.length === 0) {
    return {
      profiles: [],
      rejections: [
        {
          field: "companies-all-box",
          reason: "no portfolio entries found in the page",
          raw: html,
        },
      ],
      fallthrough: tallySectorFallthrough([]),
    };
  }

  const profiles: ScrapedProfile[] = [];
  const rejections: IngestRejection[] = [];
  const sectorOutcomes: SectorRecordOutcome[] = [];

  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]! + BOX_OPEN_TAG.length;
    const end = i + 1 < starts.length ? starts[i + 1]! : html.length;
    const result = parseBox(html.slice(start, end), capture);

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
