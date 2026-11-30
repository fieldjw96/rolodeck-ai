import { describe, expect, it } from "vitest";

import { parseCoverageArgs } from "./options";
import { COVERAGE_PERSONA_IDS } from "./personas";

/**
 * The report's flags. `scripts/report-coverage.ts` turns every one of these throws into a
 * non-zero exit through `describeFailure`, so what is tested here is the whole of the decision
 * the command makes before it connects to anything.
 */

describe("the coverage report's options", () => {
  it("reports every persona and writes no JSON by default", () => {
    const { personas, jsonPath } = parseCoverageArgs([]);

    expect(personas.map((persona) => persona.id)).toEqual(
      COVERAGE_PERSONA_IDS,
    );
    expect(jsonPath).toBeNull();
  });

  it("takes a path to write the JSON to", () => {
    expect(parseCoverageArgs(["--json", "coverage-report.json"]).jsonPath).toBe(
      "coverage-report.json",
    );
  });

  it("limits the report to one persona", () => {
    expect(
      parseCoverageArgs(["--persona", "climate-hardware"]).personas.map(
        (persona) => persona.id,
      ),
    ).toEqual(["climate-hardware"]);
  });

  it("takes both, in either order", () => {
    for (const argv of [
      ["--json", "out.json", "--persona", "devtools-infra"],
      ["--persona", "devtools-infra", "--json", "out.json"],
    ]) {
      const { personas, jsonPath } = parseCoverageArgs(argv);

      expect(personas.map((persona) => persona.id)).toEqual([
        "devtools-infra",
      ]);
      expect(jsonPath).toBe("out.json");
    }
  });

  it("refuses a persona id that is not one, naming the ids that are", () => {
    expect(() => parseCoverageArgs(["--persona", "mba"])).toThrow(
      /mba is not a persona/,
    );

    for (const id of COVERAGE_PERSONA_IDS) {
      expect(() => parseCoverageArgs(["--persona", "mba"])).toThrow(
        new RegExp(id),
      );
    }
  });

  it("refuses a flag with nothing after it", () => {
    expect(() => parseCoverageArgs(["--json"])).toThrow(/needs a path/);
    expect(() => parseCoverageArgs(["--persona"])).toThrow(/--persona needs/);
  });

  it("refuses an option it does not take, rather than ignoring it", () => {
    expect(() => parseCoverageArgs(["--personas", "all"])).toThrow(
      /--personas is not an option/,
    );
    expect(() => parseCoverageArgs(["coverage-report.json"])).toThrow(
      /is not an option/,
    );
  });
});
