// @vitest-environment node
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { resolveCompanies } from "./company-identity";
import {
  buildDuplicatesReport,
  formatDuplicatesReport,
  parseDuplicatesArgs,
  type DuplicatesReport,
  type ReportedRow,
} from "./duplicates-report";
import { nameKeyOfText, normaliseWebsiteHost } from "./luma-event-hosts";

/**
 * The report over the same 30 November 2026 captures the identity rules are tested against, so
 * what it counts is held to the cases docs/adr/0028 was written from rather than to data made up
 * for a formatter.
 */
const CASES_PATH = fileURLToPath(
  new URL("../../db/fixtures/company-identity/cases.json", import.meta.url),
);

const rowSchema = z.object({
  id: z.string(),
  source: z.string(),
  name: z.string(),
  website: z.string().nullable(),
  location: z.string().nullable(),
  founderNames: z.array(z.string()),
});

let report: DuplicatesReport;
let reported: ReportedRow[];

beforeAll(async () => {
  const cases = z
    .array(z.object({ rows: z.array(rowSchema) }))
    .parse(JSON.parse(await readFile(CASES_PATH, "utf8")));

  const rows = cases.flatMap((entry) =>
    entry.rows.map((row) => ({
      id: row.id,
      name: row.name,
      nameKey: nameKeyOfText(row.name),
      websiteHost: normaliseWebsiteHost(row.website),
      location: row.location,
      founderNames: row.founderNames,
      source: row.source,
    })),
  );

  reported = rows;
  report = buildDuplicatesReport(rows, resolveCompanies(rows));
});

describe("the duplicates report", () => {
  it("counts the Catalogue it read", () => {
    expect(report.profiles).toBe(reported.length);
    // Five host joins, one name join, and four pairs left apart as two companies each.
    expect(report.companies).toBe(16);
    expect(report.companiesWithSiblings).toBe(6);
  });

  it("counts the Companies each rule joined", () => {
    expect(report.groupsByRule).toEqual({
      host: 5,
      "name+city": 0,
      "name+founder": 0,
      "name-only": 1,
    });
  });

  it("counts the Companies each pair of Sources both found", () => {
    expect(report.acrossSources).toEqual([
      // Cambio, Prohost, Vanta and DoorDash.
      { sources: ["pear", "ycombinator"], companies: 4 },
      // Jo and Datacurve.
      { sources: ["afore", "ycombinator"], companies: 2 },
    ]);
  });

  it("names every probable pair with both names, hosts, Sources and the reason", () => {
    expect(report.probable).toEqual(
      expect.arrayContaining([
        {
          reason: "same-host-different-name",
          names: ["Fieldbook", "Flexport"],
          hosts: ["flexport.com", "flexport.com"],
          sources: ["pear", "ycombinator"],
        },
        {
          reason: "same-name-different-city",
          names: ["Contrast", "Contrast"],
          hosts: ["mismatch.app", null],
          sources: ["ycombinator", "a16z-speedrun"],
        },
        {
          reason: "same-name-different-city",
          names: ["Flip", "Flip"],
          hosts: ["justflip.com", null],
          sources: ["ycombinator", "a16z-speedrun"],
        },
      ]),
    );
    expect(report.probable).toHaveLength(3);
  });

  /**
   * The three-Source "Camber": two companies under one name, and a third row with no website of
   * its own that the rules refuse to place at either. The report is where an operator sees that,
   * so the pairs have to reach it with the hosts that disagree.
   */
  it("names the pairs a row with no website of its own left undecided", () => {
    const rows = [
      {
        id: "a",
        name: "Camber",
        nameKey: "camber",
        websiteHost: "camber.health",
        location: "New York, NY",
        founderNames: [],
        source: "ycombinator",
      },
      {
        id: "b",
        name: "Camber",
        nameKey: "camber",
        websiteHost: "cambercloud.com",
        location: null,
        founderNames: [],
        source: "pear",
      },
      {
        id: "c",
        name: "Camber",
        nameKey: "camber",
        websiteHost: null,
        location: null,
        founderNames: [],
        source: "afore",
      },
    ];
    const undecided = buildDuplicatesReport(rows, resolveCompanies(rows));

    expect(undecided.companies).toBe(3);
    expect(undecided.companiesWithSiblings).toBe(0);
    expect(undecided.probable).toEqual([
      {
        reason: "same-name-ambiguous-host",
        names: ["Camber", "Camber"],
        hosts: ["camber.health", null],
        sources: ["ycombinator", "afore"],
      },
      {
        reason: "same-name-ambiguous-host",
        names: ["Camber", "Camber"],
        hosts: ["cambercloud.com", null],
        sources: ["pear", "afore"],
      },
    ]);
    expect(formatDuplicatesReport(undecided)).toContain("one name, two hosts");
  });

  it("reads as a report rather than as a dump", () => {
    const text = formatDuplicatesReport(report);

    expect(text).toContain("16 companies");
    expect(text).toContain("a shared website host");
    expect(text).toContain("pear ∩ ycombinator");
    expect(text).toContain("one host, two names");
    expect(text).toContain('"Fieldbook" (flexport.com, pear)');
    expect(text).toContain("no website");
  });

  it("says so plainly when there is nothing to report", () => {
    const empty = buildDuplicatesReport([], resolveCompanies([]));
    const text = formatDuplicatesReport(empty);

    expect(text).toContain("No company was found by two Sources.");
    expect(text).toContain("No probable pair");
  });
});

describe("its arguments", () => {
  it("takes a file to write, or nothing at all", () => {
    expect(parseDuplicatesArgs([])).toEqual({ jsonPath: null });
    expect(parseDuplicatesArgs(["--json", "out.json"])).toEqual({
      jsonPath: "out.json",
    });
  });

  it("refuses an argument it does not know, rather than ignoring it", () => {
    expect(() => parseDuplicatesArgs(["--json"])).toThrow(
      "--json needs a file to write",
    );
    expect(() => parseDuplicatesArgs(["--write"])).toThrow(
      "unknown argument: --write",
    );
  });
});
