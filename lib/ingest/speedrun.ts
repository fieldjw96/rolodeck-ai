import { z } from "zod";

import {
  NOT_STATED_STAGE,
  parseProfileInput,
  type IngestRejection,
} from "../../db/profile-input";
import { logLine } from "../observability/log";
import { issueField } from "../zod/issues";
import {
  attribute,
  type Capture,
  type FieldProvenance,
  type ScrapedProfile,
} from "./scraped-profile";
import {
  sectorFromTags,
  tallySectorFallthrough,
  type SectorFallthrough,
  type SectorRecordOutcome,
} from "./sector";

/**
 * Parses a16z speedrun's own public company list and company pages into validated
 * `ProfileInput` records.
 *
 * Parsing only: nothing here fetches, and nothing here writes, which is what lets this be
 * tested offline against the captures in `db/fixtures/`. Fetching is `scripts/ingest-speedrun.ts`,
 * through `lib/ingest/accelerator-fetch.ts` — the same client the other accelerator batch pages
 * use, since speedrun needs nothing of its own beyond one request a second to one host.
 *
 * Both the list and a company page embed their record as a Next.js `__NEXT_DATA__` payload, a
 * plain JSON `<script>` rather than markup to scrape, which is why each parser reads that script
 * tag through Zod rather than the surrounding HTML. Per CLAUDE.md, scraped data is hostile: a
 * missing key, or one that changed type, is a rejection naming the field rather than an
 * `undefined` reaching a Profile. `z.looseObject` leaves every key this Source does not read
 * alone, so a field speedrun adds tomorrow is not an outage.
 *
 * Cohort SR007 is the only one the list's server-rendered page states; earlier cohorts load
 * client-side from an API this module never calls. See `scripts/ingest-speedrun.ts`'s own header
 * for `robots.txt` and the Terms decision this Source runs under.
 */

export const SPEEDRUN_SOURCE = "a16z-speedrun";

export const SPEEDRUN_ORIGIN = "https://speedrun.a16z.com";

export const SPEEDRUN_LIST_URL = `${SPEEDRUN_ORIGIN}/companies`;

/** The URL speedrun's own page for one company lives at, and what every speedrun Profile's
 * `links.sourcePage` links back to. */
export function speedrunCompanyUrl(slug: string): string {
  return `${SPEEDRUN_ORIGIN}/companies/${slug}`;
}

const NEXT_DATA_PATTERN =
  /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/;

/** A founder's biography is the only prose besides the one-liner this Source keeps, and even
 * that is cut down: nothing past this length is stored. */
export const FOUNDER_BIO_MAX_LENGTH = 280;

/** A trimmed value, or undefined when there was nothing worth carrying. */
function trimmed(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
}

/** A founder's introduction, trimmed and cut to `FOUNDER_BIO_MAX_LENGTH` characters. */
function truncatedBio(value: string | null | undefined): string | undefined {
  const text = trimmed(value);
  return text === undefined ? undefined : text.slice(0, FOUNDER_BIO_MAX_LENGTH);
}

/**
 * An object holding only the entries with a value, so that a page's blank string becomes an
 * absent key rather than a value `profileInputSchema` would reject as blank or not a URL.
 */
function stated<T extends Record<string, string | undefined>>(
  entries: T,
): Partial<Record<keyof T, string>> {
  return Object.fromEntries(
    Object.entries(entries).filter(([, value]) => value !== undefined),
  ) as Partial<Record<keyof T, string>>;
}

/**
 * Reads the whole page's `__NEXT_DATA__` payload, or throws naming what stopped it: no such
 * script tag, a payload that is not JSON, or one that does not match `schema`.
 */
function readNextData<T>(html: string, schema: z.ZodType<T>, what: string): T {
  const match = NEXT_DATA_PATTERN.exec(html);

  if (match?.[1] === undefined) {
    throw new Error(`no __NEXT_DATA__ payload found in ${what}`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(match[1]);
  } catch {
    throw new Error(`${what}'s __NEXT_DATA__ payload was not valid JSON`);
  }

  const parsed = schema.safeParse(payload);

  if (!parsed.success) {
    // A failed safeParse always carries at least one issue.
    const issue = parsed.error.issues[0]!;
    throw new Error(
      `${what} changed shape at ${issueField(issue)}: ${issue.message}`,
    );
  }

  return parsed.data;
}

const speedrunListCompanySchema = z.looseObject({ slug: z.string() });

const speedrunListPayloadSchema = z.looseObject({
  props: z.looseObject({
    pageProps: z.looseObject({
      list: z.looseObject({
        companies: z.array(speedrunListCompanySchema),
      }),
    }),
  }),
});

/**
 * The slugs the companies list states, in the order it states them. Never deduplicated or
 * filtered here: this is discovery, not judgement, and the list is this Source's one honest
 * account of which companies exist. Throws, naming what changed, on a page with no usable
 * payload at all — an empty list of slugs is the script's call to make, not this parser's.
 */
export function parseSpeedrunList(html: string): readonly string[] {
  const data = readNextData(
    html,
    speedrunListPayloadSchema,
    "the speedrun companies list page",
  );

  return data.props.pageProps.list.companies.map((company) => company.slug);
}

/**
 * One entry in a company page's `founders`. Loose for the same reason the company is: the
 * payload also carries `slug` and `photoUrl`, which are deliberately never read — there is no
 * photograph, and a founder's own slug on speedrun's site is not a fact about them worth storing.
 */
const speedrunFounderSchema = z.looseObject({
  name: z.string(),
  title: z.string().nullish(),
  introduction: z.string().nullish(),
  linkedinUrl: z.string().nullish(),
});

/**
 * The shape one speedrun company page's payload has to have for a Profile to be readable from
 * it. `description`, `logoUrl`, `coverImageUrl` and `faces` are read by nobody: per the Ticket,
 * only the one-liner and a founder's own introduction are kept, and no image at all.
 */
const speedrunCompanySchema = z.looseObject({
  slug: z.string(),
  name: z.string(),
  oneLiner: z.string(),
  industries: z.array(z.string()),
  location: z.string().nullish(),
  websiteUrl: z.string().nullish(),
  linkedinUrl: z.string().nullish(),
  xUrl: z.string().nullish(),
  githubUrl: z.string().nullish(),
  founders: z.array(speedrunFounderSchema).nullish(),
});

const speedrunCompanyPayloadSchema = z.looseObject({
  props: z.looseObject({
    pageProps: z.looseObject({ company: speedrunCompanySchema }),
  }),
});

export type SpeedrunCompanyResult =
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
): SpeedrunCompanyResult {
  return { success: false, rejection: { field, reason, raw } };
}

/**
 * A company page lists no industry at all, still needing a sector: see `logSectorAbsent` in
 * `yc-company-page.ts` for the same judgement about the same event. Called only for this log
 * line; `sectorFromTags` has already chosen `other` by the time a caller reaches here.
 */
function logSectorAbsent(): void {
  logLine({ level: "info", event: "sector_absent" });
}

/** The founders as the page states them, or undefined when it states none. Never an empty list:
 * a page with no founders has not said the company has none. See `founderListSchema`. */
function foundersFrom(
  founders: readonly z.infer<typeof speedrunFounderSchema>[] | null | undefined,
): Record<string, string>[] | undefined {
  if (founders === null || founders === undefined || founders.length === 0) {
    return undefined;
  }

  return founders.map((founder) =>
    stated({
      // Not trimmed away to nothing silently: a blank name is left in place for
      // `founderSchema` to reject, naming the field.
      name: founder.name.trim(),
      role: trimmed(founder.title),
      bio: truncatedBio(founder.introduction),
      linkedin: trimmed(founder.linkedinUrl),
    }),
  );
}

/**
 * Parses one speedrun company page. Returns the validated record, or a rejection naming the
 * single field that stopped it — whether that field was missing from the page, was not the type
 * the page used to hold, or failed `profileInputSchema` once extracted.
 *
 * Never throws: malformed HTML, an absent payload and unparseable JSON are all rejections, so a
 * batch of pages cannot be aborted by one bad member — unlike `parseSpeedrunList`, which throws,
 * because one company's page failing is a dead company and the whole list failing is a dead
 * Source.
 */
export function parseSpeedrunCompany(
  html: string,
  capture: Capture,
): SpeedrunCompanyResult {
  const match = NEXT_DATA_PATTERN.exec(html);

  if (match?.[1] === undefined) {
    return rejected(
      "__NEXT_DATA__",
      "no __NEXT_DATA__ payload found in the page",
      html,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(match[1]);
  } catch {
    return rejected(
      "__NEXT_DATA__",
      "the page's __NEXT_DATA__ payload was not valid JSON",
      html,
    );
  }

  const page = speedrunCompanyPayloadSchema.safeParse(payload);

  if (!page.success) {
    // A failed safeParse always carries at least one issue.
    const issue = page.error.issues[0]!;
    return rejected(issueField(issue), issue.message, payload);
  }

  const company = page.data.props.pageProps.company;
  const { sector, outcome: sectorOutcome } = sectorFromTags(company.industries);
  if (sectorOutcome.kind === "absent") {
    logSectorAbsent();
  }

  const candidate: Record<string, unknown> = {
    name: trimmed(company.name),
    // The one-liner is the only prose this Source keeps; the page's own long `description` is
    // never read. See the module comment.
    description: trimmed(company.oneLiner),
    sector,
    // The page states no funding round at all, so there is nothing to derive even an `enriched`
    // stage from — unlike a YC page's headcount. See docs/adr/0015.
    stage: NOT_STATED_STAGE,
  };

  const website = trimmed(company.websiteUrl);
  if (website !== undefined) {
    candidate.website = website;
  }

  const location = trimmed(company.location);
  if (location !== undefined) {
    candidate.location = location;
  }

  const founders = foundersFrom(company.founders);
  if (founders !== undefined) {
    candidate.founders = founders;
  }

  // `sourcePage` is always stated, whatever else the page does or does not carry, which is what
  // lets every speedrun Company Profile link back to its own speedrun page. See CLAUDE.md's
  // CODEOWNERS note aside, and the Ticket's own Acceptance Criterion for why.
  candidate.links = stated({
    linkedin: trimmed(company.linkedinUrl),
    twitter: trimmed(company.xUrl),
    github: trimmed(company.githubUrl),
    sourcePage: speedrunCompanyUrl(company.slug),
  });

  const input = parseProfileInput(candidate);

  if (!input.success) {
    return { success: false, rejection: input.rejection };
  }

  const scraped = attribute(capture, "scraped");
  const sectorProvenance: FieldProvenance =
    sectorOutcome.kind === "absent" ? attribute(capture, "enriched") : scraped;

  return {
    success: true,
    sectorOutcome,
    profile: {
      input: input.data,
      attribution: {
        name: scraped,
        description: scraped,
        sector: sectorProvenance,
        // The page states no round; see above. The marker itself is the pipeline's, not the
        // page's own statement, the same judgement `yc-company-page.ts` makes for a page with no
        // usable team size.
        stage: attribute(capture, "enriched"),
        website: input.data.website === undefined ? null : scraped,
        location: input.data.location === undefined ? null : scraped,
        founders: input.data.founders === undefined ? null : scraped,
        // `links` is never absent: `sourcePage` is always stated. See above.
        links: scraped,
      },
    },
  };
}

export type SpeedrunCompanyPage = {
  readonly html: string;
  readonly capture: Capture;
};

/** The result of parsing a batch of company pages, the same shape `parseCompanyPages` in
 * `yc-company-page.ts` returns for the same reason. */
export type SpeedrunCompanyBatch = {
  readonly profiles: readonly ScrapedProfile[];
  readonly rejections: readonly IngestRejection[];
  readonly fallthrough: SectorFallthrough;
};

export function parseSpeedrunCompanies(
  pages: Iterable<SpeedrunCompanyPage>,
): SpeedrunCompanyBatch {
  const profiles: ScrapedProfile[] = [];
  const rejections: IngestRejection[] = [];
  const sectorOutcomes: SectorRecordOutcome[] = [];

  for (const page of pages) {
    const result = parseSpeedrunCompany(page.html, page.capture);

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
