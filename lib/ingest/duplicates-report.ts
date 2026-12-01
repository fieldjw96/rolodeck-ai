import {
  joinRuleOfGroup,
  type CompanyResolution,
  type JoinRule,
  type ProbableReason,
} from "./company-identity";

/**
 * What `npm run report:duplicates` prints: what docs/adr/0028's identity rules did to the live
 * Catalogue, and what they deliberately refused to decide.
 *
 * Pure, and separate from the script, so the shape of the report is tested without a database
 * and the script is left with nothing but the connection and the file.
 */

/** One Company Profile as the report reads it: the identity fields, plus its Source. */
export type ReportedRow = {
  readonly id: string;
  readonly name: string;
  readonly websiteHost: string | null;
  readonly source: string;
};

/** How many Companies each rule joined. A Company of one row was joined by no rule. */
export type RuleCounts = Readonly<Record<JoinRule, number>>;

/** How many Companies two Sources both found. */
export type SourcePairOverlap = {
  readonly sources: readonly [string, string];
  readonly companies: number;
};

/** A pair the rules left apart, with everything a human needs to decide it themselves. */
export type ReportedProbablePair = {
  readonly reason: ProbableReason;
  readonly names: readonly [string, string];
  readonly hosts: readonly [string | null, string | null];
  readonly sources: readonly [string, string];
};

export type DuplicatesReport = {
  readonly profiles: number;
  readonly companies: number;
  /** Companies more than one Company Profile makes up. */
  readonly companiesWithSiblings: number;
  readonly groupsByRule: RuleCounts;
  readonly acrossSources: readonly SourcePairOverlap[];
  readonly probable: readonly ReportedProbablePair[];
};

const EMPTY_RULE_COUNTS: RuleCounts = {
  host: 0,
  "name+city": 0,
  "name+founder": 0,
  "name-only": 0,
};

/** The two ids of a pair as the report names them, in the order the resolution gave them. */
function pairOf<T>(
  ids: readonly [string, string],
  read: (id: string) => T,
): readonly [T, T] {
  return [read(ids[0]), read(ids[1])];
}

export function buildDuplicatesReport(
  rows: readonly ReportedRow[],
  resolution: CompanyResolution,
): DuplicatesReport {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const groupsByRule: Record<JoinRule, number> = { ...EMPTY_RULE_COUNTS };
  const overlaps = new Map<string, number>();
  let companiesWithSiblings = 0;

  for (const group of resolution.groups) {
    if (group.length < 2) {
      continue;
    }

    companiesWithSiblings += 1;

    const rule = joinRuleOfGroup(group, resolution.joins);

    if (rule !== null) {
      groupsByRule[rule] += 1;
    }

    // Every pair of Sources this one Company was found under, counted once per Company however
    // many rows each Source wrote: two Sources overlapping is a fact about the company.
    const sources = [
      ...new Set(group.map((id) => byId.get(id)?.source ?? "unknown")),
    ].sort();

    for (let i = 0; i < sources.length; i += 1) {
      for (let j = i + 1; j < sources.length; j += 1) {
        const key = `${sources[i]!}\u0000${sources[j]!}`;
        overlaps.set(key, (overlaps.get(key) ?? 0) + 1);
      }
    }
  }

  const acrossSources = [...overlaps.entries()]
    .map(([key, companies]) => {
      const [first, second] = key.split("\u0000");
      return {
        sources: [first!, second!] as const,
        companies,
      };
    })
    .sort(
      (first, second) =>
        second.companies - first.companies ||
        first.sources[0].localeCompare(second.sources[0]) ||
        first.sources[1].localeCompare(second.sources[1]),
    );

  const probable = resolution.probable.map((pair) => ({
    reason: pair.reason,
    names: pairOf(pair.ids, (id) => byId.get(id)?.name ?? id),
    hosts: pairOf(pair.ids, (id) => byId.get(id)?.websiteHost ?? null),
    sources: pairOf(pair.ids, (id) => byId.get(id)?.source ?? "unknown"),
  }));

  return {
    profiles: rows.length,
    companies: resolution.groups.length,
    companiesWithSiblings,
    groupsByRule,
    acrossSources,
    probable,
  };
}

const RULE_WORDS: Readonly<Record<JoinRule, string>> = {
  host: "a shared website host",
  "name+city": "a shared name and city",
  "name+founder": "a shared name and Founder",
  "name-only": "a shared name, one side stating no place",
};

const REASON_WORDS: Readonly<Record<ProbableReason, string>> = {
  "same-host-different-name": "one host, two names",
  "same-name-different-city": "one name, two cities",
  "same-name-ambiguous-host": "one name, two hosts",
};

const host = (value: string | null) => value ?? "no website";

/** The report as an operator reads it on a terminal. */
export function formatDuplicatesReport(report: DuplicatesReport): string {
  const lines: string[] = [];

  lines.push(
    `${report.profiles} Company Profiles, ${report.companies} companies, ` +
      `${report.companiesWithSiblings} of them found more than once.`,
  );

  lines.push("");
  lines.push("Joined by:");
  for (const [rule, words] of Object.entries(RULE_WORDS) as [
    JoinRule,
    string,
  ][]) {
    lines.push(`  ${String(report.groupsByRule[rule])}  ${words}`);
  }

  lines.push("");
  if (report.acrossSources.length === 0) {
    lines.push("No company was found by two Sources.");
  } else {
    lines.push("Companies two Sources both found:");
    for (const overlap of report.acrossSources) {
      lines.push(
        `  ${String(overlap.companies)}  ${overlap.sources[0]} ∩ ${overlap.sources[1]}`,
      );
    }
  }

  lines.push("");
  if (report.probable.length === 0) {
    lines.push("No probable pair: every pair the rules saw, they decided.");
  } else {
    lines.push(
      `${String(report.probable.length)} probable pairs, left apart on purpose:`,
    );
    for (const pair of report.probable) {
      lines.push(
        `  [${REASON_WORDS[pair.reason]}] ` +
          `"${pair.names[0]}" (${host(pair.hosts[0])}, ${pair.sources[0]}) ` +
          `vs "${pair.names[1]}" (${host(pair.hosts[1])}, ${pair.sources[1]})`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * `--json <file>`, and nothing else. A path the report may write, which is the one thing this
 * script writes anywhere: the Catalogue is read inside a transaction Postgres holds read-only.
 */
export function parseDuplicatesArgs(argv: readonly string[]): {
  jsonPath: string | null;
} {
  let jsonPath: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;

    if (arg === "--json") {
      const value = argv[i + 1];

      if (value === undefined || value.startsWith("--")) {
        throw new Error("--json needs a file to write");
      }

      jsonPath = value;
      i += 1;
      continue;
    }

    throw new Error(`unknown argument: ${arg}`);
  }

  return { jsonPath };
}
