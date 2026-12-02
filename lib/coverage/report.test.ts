import { describe, expect, it } from "vitest";

import {
  COVERAGE_COHORTS,
  COVERAGE_MEASURE_LABELS,
  COVERAGE_MEASURES,
  coverageMeasuresSchema,
  coverageReportSchema,
  formatCoverageMarkdown,
  share,
  type CoverageCohort,
  type CoverageReport,
} from "./report";

/**
 * The shape and the formatter, held apart from any database: a report object written out by
 * hand is the only way to test that an empty cohort renders as "n/a" rather than as 0%, since a
 * seeded Catalogue that happens to produce one is a fixture nobody would trust.
 */

const cohort = (count: number, held: number): CoverageCohort => ({
  count,
  measures: {
    website: share(held, count),
    location: share(held, count),
    founders: share(held, count),
    bay_area_location: share(held, count),
    sector_known: share(held, count),
    stage_known: share(held, count),
    recent_news: share(held, count),
    upcoming_event: share(held, count),
  },
});

const REPORT: CoverageReport = {
  generatedAt: "2026-11-30T17:00:00.000Z",
  today: "2026-11-30",
  personas: [
    {
      id: "devtools-infra",
      description: "An engineer turned MBA after developer tools.",
      deck: cohort(300, 111),
      matching: cohort(40, 7),
      top50: cohort(0, 0),
    },
  ],
  eventsPerWeek: [
    {
      week: 0,
      start: "2026-11-30",
      end: "2026-12-07",
      events: 5,
      bayAreaLocation: 3,
    },
    {
      week: 1,
      start: "2026-12-07",
      end: "2026-12-14",
      events: 0,
      bayAreaLocation: 0,
    },
  ],
  catalogue: {
    profiles: 420,
    nameKeys: 400,
    perSource: [
      { source: "sec-form-d", profiles: 220 },
      { source: "yc", profiles: 200 },
    ],
    siblingGroups: 18,
    sharedWebsiteGroups: 4,
    duplicateEventGroups: 6,
    duplicateEventRows: 7,
    growthStage: 11,
    archived: 230,
    // Below `archived` on purpose: ten of the archived rows are a Retired Source's Sibling of a
    // company a live Source also found, which keeps its record. See docs/adr/0031.
    archivedCompanies: 220,
    archivedPerReason: [
      { reason: "retired-source", profiles: 228, companies: 219 },
      { reason: "source-stated-exit", profiles: 2, companies: 2 },
    ],
  },
};

describe("the coverage report's shape", () => {
  it("names a measure for every one the vocabulary lists, and no others", () => {
    expect(Object.keys(coverageMeasuresSchema.shape).sort()).toEqual(
      [...COVERAGE_MEASURES].sort(),
    );
  });

  it("names a cohort for every one the vocabulary lists", () => {
    const persona = coverageReportSchema.shape.personas.element.shape;

    for (const name of COVERAGE_COHORTS) {
      expect(persona).toHaveProperty(name);
    }
  });

  it("accepts a report written out by hand", () => {
    expect(coverageReportSchema.parse(REPORT)).toEqual(REPORT);
  });

  it("refuses a field nobody put in the shape, so a name could not be smuggled in", () => {
    expect(
      coverageReportSchema.safeParse({
        ...REPORT,
        companies: ["Sprocket"],
      }).success,
    ).toBe(false);
  });

  it("refuses a percentage that is not one, and a count that is not whole", () => {
    expect(
      coverageReportSchema.safeParse({
        ...REPORT,
        catalogue: { ...REPORT.catalogue, profiles: 1.5 },
      }).success,
    ).toBe(false);
  });
});

describe("a measure's share of its cohort", () => {
  it("rounds to one decimal place", () => {
    expect(share(1, 3)).toEqual({ count: 1, percentage: 33.3 });
    expect(share(2, 3)).toEqual({ count: 2, percentage: 66.7 });
    expect(share(111, 300)).toEqual({ count: 111, percentage: 37 });
  });

  it("is null, never NaN, where the cohort is empty", () => {
    expect(share(0, 0)).toEqual({ count: 0, percentage: null });
  });

  it("is 100 where every company in the cohort has it", () => {
    expect(share(7, 7)).toEqual({ count: 7, percentage: 100 });
  });
});

describe("formatting the report as Markdown", () => {
  const markdown = formatCoverageMarkdown(REPORT);

  it("is pure: the same report renders the same text", () => {
    expect(formatCoverageMarkdown(REPORT)).toBe(markdown);
  });

  it("heads each persona with its id and description", () => {
    expect(markdown).toContain("## devtools-infra");
    expect(markdown).toContain("An engineer turned MBA after developer tools.");
  });

  it("names the three cohorts as the columns", () => {
    expect(markdown).toContain("| Measure | Deck | Matching | Top 50 |");
  });

  it("gives each cohort's own size as the denominator row", () => {
    expect(markdown).toContain("| Companies | 300 | 40 | 0 |");
  });

  it("renders every measure as n (p%), one decimal place", () => {
    expect(markdown).toContain(
      "| Website | 111 (37.0%) | 7 (17.5%) | 0 (n/a) |",
    );
    expect(markdown).toContain(
      "| News in the last 90 days | 111 (37.0%) | 7 (17.5%) | 0 (n/a) |",
    );
  });

  it("gives a row to every measure and to nothing else", () => {
    const personaTable = markdown
      .split("## Bay Area Events per week")[0]!
      .split("\n")
      .filter((line) => line.startsWith("|"));

    for (const measure of COVERAGE_MEASURES) {
      expect(
        personaTable.filter((row) =>
          row.startsWith(`| ${COVERAGE_MEASURE_LABELS[measure]} |`),
        ),
      ).toHaveLength(1);
    }

    // One row per measure, plus the Companies row and the two table-head rows.
    expect(personaTable).toHaveLength(COVERAGE_MEASURES.length + 3);
  });

  it("tabulates the Events weeks, including an empty one", () => {
    expect(markdown).toContain("## Bay Area Events per week");
    expect(markdown).toContain("| 0 | 2026-11-30 | 2026-12-07 | 5 | 3 |");
    expect(markdown).toContain("| 1 | 2026-12-07 | 2026-12-14 | 0 | 0 |");
  });

  it("tabulates Catalogue health and the Sources, labelling growth as a proxy", () => {
    expect(markdown).toContain("| Company Profiles | 420 |");
    expect(markdown).toContain("| Distinct `name_key`s | 400 |");
    expect(markdown).toMatch(/Sibling groups[^|]*\| 18 \|/);
    expect(markdown).toMatch(/Shared website hosts[^|]*\| 4 \|/);
    expect(markdown).toMatch(/Duplicate Event groups[^|]*\| 6 \|/);
    expect(markdown).toMatch(/Duplicate Event rows[^|]*\| 7 \|/);
    expect(markdown).toMatch(/proxy for public or acquired[^|]*\| 11 \|/);
    expect(markdown).toContain("| `yc` | 200 |");
  });

  it("tabulates the Archived counts, and each reason's share of both", () => {
    expect(markdown).toMatch(/Archived Company Profiles \(hidden[^|]*\| 230 \|/);
    expect(markdown).toMatch(/Archived Companies \(every Sibling[^|]*\| 220 \|/);
    expect(markdown).toContain(
      "| Archived Company Profiles, `retired-source` | 228 |",
    );
    expect(markdown).toContain(
      "| Archived Companies, `retired-source` | 219 |",
    );
    expect(markdown).toContain(
      "| Archived Company Profiles, `source-stated-exit` | 2 |",
    );
    expect(markdown).toContain(
      "| Archived Companies, `source-stated-exit` | 2 |",
    );
  });

  it("says when it was taken and which day its date measures are relative to", () => {
    expect(markdown).toContain("2026-11-30T17:00:00.000Z");
    expect(markdown).toContain("2026-11-30");
  });

  it("says it is read-only through the ingest role", () => {
    expect(markdown).toContain("rolodeck_ingest");
  });
});
