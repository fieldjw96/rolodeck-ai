import { count, sql } from "drizzle-orm";
import type { Database } from "../../db/connection";
import { profiles } from "../../db/schema";

/**
 * Statistics about the Companies that more than one Source found — the Siblings the Deck
 * collapses on read. Counted by `company_id` since docs/adr/0028 rather than by `name_key`: two
 * namesakes in two cities were never one company, and a company two Sources spelled differently
 * was always one.
 */
export interface DuplicateStats {
  totalProfiles: number;
  profilesInMultipleSources: number;
  percentageInMultipleSources: number;
  worstOffenders: Array<{
    /** The `company_id`, or the Profile's own id where the assignment has not reached it. */
    companyKey: string;
    /** Every name the group's Company Profiles carry, sorted, so a reader can tell which it is. */
    names: string[];
    sources: string[];
    count: number;
  }>;
}

/**
 * Runs `work` inside a transaction Postgres itself holds read-only.
 *
 * This is what makes the duplicate report read-only in fact rather than by intention. The
 * ingest role it connects as can INSERT and UPDATE `profiles` (ADR 0013), so "this function
 * only happens to issue SELECTs" is a promise about today's code, not a property anyone can
 * test. `SET TRANSACTION READ ONLY` is: any INSERT, UPDATE, DELETE or DDL inside the
 * transaction fails with "cannot execute ... in a read-only transaction", whatever the
 * role's grants, so a future edit that adds a write fails loudly instead of silently
 * mutating production.
 */
export async function readOnly<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`);
    return work(tx);
  });
}

/**
 * Analyze how many Company Profiles appear under multiple Sources, by Company.
 * Returns a DuplicateStats object with the count, percentage, and worst offenders.
 *
 * Every query runs inside {@link readOnly}, so the report cannot write even though the
 * connection it is given could.
 */
export async function measureProfileDuplicates(
  db: Database,
): Promise<DuplicateStats> {
  return readOnly(db, (tx) => measure(tx));
}

async function measure(db: Database): Promise<DuplicateStats> {
  // Get total count of all profiles
  const totalResult = await db.select({ count: count() }).from(profiles);

  const totalProfiles = totalResult[0]?.count ?? 0;

  // Find profiles that appear under multiple sources using raw SQL subquery
  // We need to use raw SQL for the aggregation and grouping
  type DuplicateRow = {
    company_key: string;
    names: string[];
    sources: string[];
    source_count: number;
    profile_count: number;
  };

  // The group key is `companyPartition` in `db/deck.ts` spelled out: a row the identity
  // assignment has not reached keys on its own id, so unassigned rows are one company each
  // rather than one company between them. See docs/adr/0028.
  const duplicatesResult = (await db.execute<DuplicateRow>(sql`
    select
      coalesce('company:' || company_id::text, 'profile:' || id::text) as company_key,
      array_agg(distinct name order by name) as names,
      array_agg(distinct source order by source) as sources,
      count(distinct source) as source_count,
      count(*) as profile_count
    from profiles
    group by 1
    having count(distinct source) > 1
    order by source_count desc, company_key asc
  `)) as unknown;

  // Handle both array and object return types depending on database driver
  let duplicatesArray: DuplicateRow[] = [];
  if (Array.isArray(duplicatesResult)) {
    duplicatesArray = duplicatesResult;
  } else if (
    duplicatesResult !== null &&
    typeof duplicatesResult === "object" &&
    "rows" in duplicatesResult
  ) {
    duplicatesArray = (duplicatesResult as { rows: DuplicateRow[] }).rows;
  }

  const profilesInMultipleSources = duplicatesArray.reduce(
    (sum, row: DuplicateRow) => sum + Number(row.profile_count),
    0,
  );
  const percentageInMultipleSources =
    totalProfiles > 0
      ? Math.round((profilesInMultipleSources / totalProfiles) * 10000) / 100
      : 0;

  return {
    totalProfiles,
    profilesInMultipleSources,
    percentageInMultipleSources,
    worstOffenders: duplicatesArray.map((row: DuplicateRow) => ({
      companyKey: row.company_key,
      names: row.names,
      sources: row.sources,
      count: Number(row.source_count),
    })),
  };
}

/**
 * Format duplicate statistics for console output.
 */
export function formatDuplicateReport(stats: DuplicateStats): string {
  const lines: string[] = [];

  lines.push(
    `Profiles under multiple sources: ${stats.profilesInMultipleSources} of ${stats.totalProfiles} ` +
      `(${stats.percentageInMultipleSources}%)`,
  );

  if (stats.worstOffenders.length === 0) {
    lines.push("No companies appear under multiple sources.");
  } else {
    lines.push("");
    lines.push("Worst offenders (appearing under most sources):");
    for (const offender of stats.worstOffenders) {
      lines.push(
        `  "${offender.names.join('" / "')}" appears under ${offender.count} sources: ${offender.sources.join(", ")}`,
      );
    }
  }

  return lines.join("\n");
}
