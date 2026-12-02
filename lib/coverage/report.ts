import { z } from "zod";

import { ARCHIVED_REASONS } from "../../db/archived-reasons";

/**
 * The one shape of a coverage report, and the one way to render it. Pure: nothing here reads a
 * database, an environment variable or a clock, so the formatter is testable on a report object
 * written out by hand and the schema is the contract `--json` writes against.
 *
 * See `db/coverage.ts` for what each measure is counted from, and `docs/coverage.md` for what
 * each one means.
 */

/**
 * What a student needs on a card before they can act on it, as the eight things the report
 * counts. Order is report order, in the Markdown and in the JSON alike.
 *
 * `website`, `location` and `founders` are the three nullable Company Profile fields a reader
 * actually uses; `bay_area_location` asks whether the location that is there is one the product
 * claims to cover; `sector_known` and `stage_known` ask whether the two controlled fields say
 * anything, since `other` and `not-stated` are honest answers rather than useful ones (docs/adr
 * 0015); and `recent_news` and `upcoming_event` ask whether the Catalogue's other two halves
 * reach this company at all.
 */
export const COVERAGE_MEASURES = [
  "website",
  "location",
  "founders",
  "bay_area_location",
  "sector_known",
  "stage_known",
  "recent_news",
  "upcoming_event",
] as const;

export type CoverageMeasure = (typeof COVERAGE_MEASURES)[number];

/**
 * The words each measure reads as in the Markdown. Typed against `CoverageMeasure`, so a
 * measure added without a label here fails `npm run typecheck` rather than rendering blank —
 * the same arrangement `STAGE_LABELS` has in `db/profile-input.ts`.
 */
export const COVERAGE_MEASURE_LABELS: Record<CoverageMeasure, string> = {
  website: "Website",
  location: "Location",
  founders: "Founders",
  bay_area_location: "Bay Area location",
  sector_known: "Sector stated (not `other`)",
  stage_known: "Stage stated (not `not-stated`)",
  recent_news: "News in the last 90 days",
  upcoming_event: "An upcoming Event",
};

/** The three denominators every measure is counted against. Order is column order. */
export const COVERAGE_COHORTS = ["deck", "matching", "top50"] as const;

export type CoverageCohortName = (typeof COVERAGE_COHORTS)[number];

export const COVERAGE_COHORT_LABELS: Record<CoverageCohortName, string> = {
  deck: "Deck",
  matching: "Matching",
  top50: "Top 50",
};

/** How many companies the `top50` cohort takes from the front of the Deck. */
export const TOP_COHORT_SIZE = 50;

/** How many whole weeks ahead the Events table counts. */
export const COVERAGE_EVENT_WEEKS = 4;

/** How far back `recent_news` looks from the report's `now`. */
export const RECENT_NEWS_DAYS = 90;

const wholeNumber = z.number().int().nonnegative();

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a calendar date as YYYY-MM-DD");

/**
 * One measure within one cohort: how many of the cohort's companies have the thing, and what
 * share of the cohort that is. `percentage` is null, never `NaN` and never 0, where the cohort
 * itself is empty: "none of nothing" is not a coverage figure, and a 0% that means "there was
 * nothing to measure" is the kind of number a report exists to stop someone acting on.
 */
export const coverageMeasureSchema = z.strictObject({
  count: wholeNumber,
  /** Rounded to one decimal place by `share` below. */
  percentage: z.number().min(0).max(100).nullable(),
});

export type CoverageMeasureCount = z.infer<typeof coverageMeasureSchema>;

/**
 * Written out field by field rather than built from `COVERAGE_MEASURES`, so the schema is a
 * type TypeScript can check a formatter against rather than a `Record<string, …>`.
 * `lib/coverage/report.test.ts` holds its keys to that list, so the two cannot drift.
 */
export const coverageMeasuresSchema = z.strictObject({
  website: coverageMeasureSchema,
  location: coverageMeasureSchema,
  founders: coverageMeasureSchema,
  bay_area_location: coverageMeasureSchema,
  sector_known: coverageMeasureSchema,
  stage_known: coverageMeasureSchema,
  recent_news: coverageMeasureSchema,
  upcoming_event: coverageMeasureSchema,
});

export const coverageCohortSchema = z.strictObject({
  /** The cohort's own size, and the denominator of every measure in it. */
  count: wholeNumber,
  measures: coverageMeasuresSchema,
});

export type CoverageCohort = z.infer<typeof coverageCohortSchema>;

export const personaCoverageSchema = z.strictObject({
  id: z.string().min(1),
  description: z.string().min(1),
  deck: coverageCohortSchema,
  matching: coverageCohortSchema,
  top50: coverageCohortSchema,
});

export type PersonaCoverage = z.infer<typeof personaCoverageSchema>;

/**
 * One week of the Bay Area Diary. `start` is inclusive and `end` exclusive, which is how four
 * weeks tile the 28 days after `today` without an Event landing in two of them.
 */
export const eventWeekSchema = z.strictObject({
  week: wholeNumber,
  start: isoDate,
  end: isoDate,
  events: wholeNumber,
  /** Of those, how many state a `location` naming a Bay Area city. */
  bayAreaLocation: wholeNumber,
});

export type EventWeek = z.infer<typeof eventWeekSchema>;

export const catalogueHealthSchema = z.strictObject({
  profiles: wholeNumber,
  nameKeys: wholeNumber,
  /** Company Profiles per Source, by Source slug, alphabetically. A slug names no company. */
  perSource: z.array(
    z.strictObject({ source: z.string().min(1), profiles: wholeNumber }),
  ),
  /** `name_key`s held by more than one Company Profile: Siblings, collapsed on read. */
  siblingGroups: wholeNumber,
  /** Website hosts shared by two or more `name_key`s: likely duplicates that are not. */
  sharedWebsiteGroups: wholeNumber,
  /**
   * `events` rows that are one Event: groups of two or more that `resolveEvents` joins, and the
   * extra rows those groups hold. Collapsed where they are read, per docs/adr/0033 — so this is
   * how much work that collapse is doing, not a count of anything a reader sees twice.
   */
  duplicateEventGroups: wholeNumber,
  duplicateEventRows: wholeNumber,
  /** Company Profiles at Stage `growth`, a proxy for public or acquired. */
  growthStage: wholeNumber,
  /**
   * Company Profiles with `archived_at` set: hidden from every signed-in read, and not deleted.
   * See docs/adr/0031 and `docs/coverage.md`.
   */
  archived: wholeNumber,
  /**
   * Of the Companies, how many have every one of their Company Profiles archived — so the
   * company itself is hidden. Always at most `archived`, and usually well below it: a company a
   * live Source also found keeps its record and loses only its Retired Source's row.
   */
  archivedCompanies: wholeNumber,
  /**
   * The two counts above by `archived_reason`, one row per reason in `ARCHIVED_REASONS` order,
   * zeroes included. A reason slug names a decision, never a company. `companies` can sum to
   * more than `archivedCompanies`, because a Company archived for both reasons is counted under
   * each; `profiles` cannot, because a row holds one reason.
   */
  archivedPerReason: z.array(
    z.strictObject({
      reason: z.enum(ARCHIVED_REASONS),
      profiles: wholeNumber,
      companies: wholeNumber,
    }),
  ),
});

export type CatalogueHealth = z.infer<typeof catalogueHealthSchema>;

export const coverageReportSchema = z.strictObject({
  generatedAt: z.iso.datetime(),
  /** Today in the Diary's time zone, from `diaryToday`. Every date measure is relative to it. */
  today: isoDate,
  personas: z.array(personaCoverageSchema),
  eventsPerWeek: z.array(eventWeekSchema),
  catalogue: catalogueHealthSchema,
});

export type CoverageReport = z.infer<typeof coverageReportSchema>;

/**
 * One measure's count and its share of `total`, rounded to one decimal place. Null rather than
 * `NaN` where `total` is 0, for the reason `coverageMeasureSchema` gives.
 */
export function share(count: number, total: number): CoverageMeasureCount {
  return {
    count,
    percentage: total === 0 ? null : Math.round((count / total) * 1000) / 10,
  };
}

/** What a cell with no denominator reads as, rather than a 0% nobody should act on. */
const NO_DENOMINATOR = "n/a";

function cell({ count, percentage }: CoverageMeasureCount): string {
  return `${count} (${percentage === null ? NO_DENOMINATOR : `${percentage.toFixed(1)}%`})`;
}

function table(header: readonly string[], rows: readonly string[][]): string[] {
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ];
}

/**
 * The report as Markdown, for stdout. Pure, and the only renderer: `--json` writes the same
 * object this reads, so the two outputs cannot disagree about a number.
 *
 * Carries no company name, website, Founder, id or email — there is none in a `CoverageReport`
 * to carry. The only strings it prints that came from the database at all are Source slugs,
 * which name a pipeline rather than a company. `db/coverage.test.ts` asserts this against a
 * seeded Catalogue rather than leaving it as an intention.
 */
export function formatCoverageMarkdown(report: CoverageReport): string {
  const lines: string[] = [
    "# Deck coverage",
    "",
    `Generated ${report.generatedAt}, for ${report.today} in the Diary's time zone.`,
    "",
    "Read-only, through the `rolodeck_ingest` role. See `docs/coverage.md`.",
  ];

  for (const persona of report.personas) {
    lines.push(
      "",
      `## ${persona.id}`,
      "",
      persona.description,
      "",
      ...table(
        ["Measure", ...COVERAGE_COHORTS.map((c) => COVERAGE_COHORT_LABELS[c])],
        [
          [
            "Companies",
            ...COVERAGE_COHORTS.map((cohort) => String(persona[cohort].count)),
          ],
          ...COVERAGE_MEASURES.map((measure) => [
            COVERAGE_MEASURE_LABELS[measure],
            ...COVERAGE_COHORTS.map((cohort) =>
              cell(persona[cohort].measures[measure]),
            ),
          ]),
        ],
      ),
    );
  }

  lines.push(
    "",
    "## Bay Area Events per week",
    "",
    ...table(
      ["Week", "From", "Until", "Events", "With a Bay Area location"],
      report.eventsPerWeek.map((week) => [
        String(week.week),
        week.start,
        week.end,
        String(week.events),
        String(week.bayAreaLocation),
      ]),
    ),
    "",
    "## Catalogue health",
    "",
    ...table(
      ["Measure", "Count"],
      [
        ["Company Profiles", String(report.catalogue.profiles)],
        ["Distinct `name_key`s", String(report.catalogue.nameKeys)],
        [
          "Sibling groups (one company, more than one Source; collapsed on read)",
          String(report.catalogue.siblingGroups),
        ],
        [
          "Shared website hosts across `name_key`s (likely duplicates, not collapsed)",
          String(report.catalogue.sharedWebsiteGroups),
        ],
        [
          "Duplicate Event groups (one Event, more than one listing; collapsed on read)",
          String(report.catalogue.duplicateEventGroups),
        ],
        [
          "Duplicate Event rows (the extra rows those groups hold)",
          String(report.catalogue.duplicateEventRows),
        ],
        [
          "Stage `growth` (a proxy for public or acquired; not an exit flag, and never read as one)",
          String(report.catalogue.growthStage),
        ],
        [
          "Archived Company Profiles (hidden from the app, not deleted)",
          String(report.catalogue.archived),
        ],
        [
          "Archived Companies (every Sibling archived, so the company is hidden)",
          String(report.catalogue.archivedCompanies),
        ],
        ...report.catalogue.archivedPerReason.flatMap((row) => [
          [
            `Archived Company Profiles, \`${row.reason}\``,
            String(row.profiles),
          ],
          [`Archived Companies, \`${row.reason}\``, String(row.companies)],
        ]),
      ],
    ),
    "",
    "### Company Profiles per Source",
    "",
    ...table(
      ["Source", "Company Profiles"],
      report.catalogue.perSource.map((row) => [
        `\`${row.source}\``,
        String(row.profiles),
      ]),
    ),
    "",
  );

  return lines.join("\n");
}
