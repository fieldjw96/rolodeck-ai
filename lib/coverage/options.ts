import {
  COVERAGE_PERSONA_IDS,
  COVERAGE_PERSONAS,
  coveragePersona,
  type CoveragePersona,
} from "./personas";

/** What `scripts/report-coverage.ts` was asked to report. */
export type CoverageOptions = {
  readonly personas: readonly CoveragePersona[];
  readonly jsonPath: string | null;
};

/**
 * The report's flags. Kept apart from the script itself so it can be tested without importing
 * an entry point that connects to Postgres as it loads.
 *
 * Every argument is refused by name rather than ignored: a typo in `--persona` that silently
 * reported all four personas would be a number nobody could interpret afterwards, and a stray
 * path with no `--json` before it would be a report that wrote nothing and said so nowhere.
 * Thrown rather than returned, because every failure this script has — a bad flag, a refused
 * connection — leaves by the same door.
 */
export function parseCoverageArgs(argv: readonly string[]): CoverageOptions {
  let personas: readonly CoveragePersona[] = COVERAGE_PERSONAS;
  let jsonPath: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];

    if (flag === "--json") {
      if (value === undefined) {
        throw new Error("--json needs a path to write the report to");
      }
      jsonPath = value;
      index += 1;
    } else if (flag === "--persona") {
      if (value === undefined) {
        throw new Error(
          `--persona needs one of: ${COVERAGE_PERSONA_IDS.join(", ")}`,
        );
      }

      const persona = coveragePersona(value);

      if (persona === undefined) {
        throw new Error(
          `--persona ${value} is not a persona; valid ids are: ${COVERAGE_PERSONA_IDS.join(", ")}`,
        );
      }

      personas = [persona];
      index += 1;
    } else {
      throw new Error(
        `${flag} is not an option this report takes; it takes --json <path> and --persona <id>`,
      );
    }
  }

  return { personas, jsonPath };
}
