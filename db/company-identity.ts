import { and, inArray, isNull, ne, or } from "drizzle-orm";

import {
  resolveCompanies,
  type CompanyIdentityRow,
  type CompanyResolution,
} from "../lib/ingest/company-identity";
import { nameKeyOfText } from "../lib/ingest/luma-event-hosts";
import type { Database } from "./connection";
import { companies, profiles } from "./schema";

/**
 * Writes the answer `resolveCompanies` gives onto `profiles.company_id`, which is what every
 * reader collapses Siblings on. See docs/adr/0028.
 *
 * The rules themselves are pure and live in `lib/ingest/company-identity.ts`; this is the half
 * that reads the Catalogue and spends their answer, so the two can be tested apart — the rules
 * against fixtures, the assignment against a real Postgres.
 */

/** What a run did. `updated` is the number of Company Profiles whose `company_id` changed. */
export type CompanyAssignment = {
  readonly groups: number;
  readonly created: number;
  readonly updated: number;
};

/** One Company Profile as the rules read it, plus the two columns only callers here need. */
export type CatalogueCompanyRow = CompanyIdentityRow & {
  readonly source: string;
  readonly companyId: string | null;
};

/**
 * Every Company Profile as the identity rules read it, Retired Sources included: a retired
 * Sibling is still a Sibling (docs/adr/0025), and leaving it out would hand its Company a
 * different identity from the one its peers hold.
 */
export async function readCatalogueCompanyRows(
  db: Database,
): Promise<CatalogueCompanyRow[]> {
  const rows = await db
    .select({
      id: profiles.id,
      name: profiles.name,
      nameKey: profiles.nameKey,
      websiteHost: profiles.websiteHost,
      location: profiles.location,
      founders: profiles.founders,
      source: profiles.source,
      companyId: profiles.companyId,
    })
    .from(profiles);

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    // `name_key` is generated from a `not null` name, so Postgres never answers null here; the
    // column is typed nullable because Drizzle describes a generated column that way, and
    // `nameKeyOfText` is the same expression rather than a stand-in for it. `website_host` is
    // genuinely nullable: not every Source states a website.
    nameKey: row.nameKey ?? nameKeyOfText(row.name),
    websiteHost: row.websiteHost,
    location: row.location,
    founderNames: (row.founders ?? []).map((founder) => founder.name),
    source: row.source,
    companyId: row.companyId,
  }));
}

/** The rules' own answer over the live Catalogue, which the duplicates report reads. */
export async function readCatalogueCompanies(db: Database): Promise<{
  readonly rows: readonly CatalogueCompanyRow[];
  readonly resolution: CompanyResolution;
}> {
  const rows = await readCatalogueCompanyRows(db);

  return { rows, resolution: resolveCompanies(rows) };
}

/**
 * Gives every Company Profile a `company_id`, creating the `companies` rows the groups need.
 *
 * Idempotent, and that is the property to keep: a group that already holds an id keeps it — the
 * id most of its members hold, the lowest `companies.id` breaking a tie — so a second run
 * updates nothing and creates nothing. Without that, every ingest run would write a new identity
 * over the whole Catalogue and the column would churn for no reason.
 *
 * One transaction, so a reader never sees half a reassignment: a Keep answers for the Siblings
 * sharing a `company_id`, and a Catalogue caught mid-write would answer for the wrong set.
 *
 * Nothing is deleted. A `companies` row whose members all moved away is left behind rather than
 * collected, which is why the ingest role holds no `DELETE` on the table (docs/adr/0028): no
 * reader reads a Company no Profile points at.
 */
export async function assignCompanyIds(
  db: Database,
): Promise<CompanyAssignment> {
  const rows = await readCatalogueCompanyRows(db);

  if (rows.length === 0) {
    return { groups: 0, created: 0, updated: 0 };
  }

  const { groups } = resolveCompanies(rows);
  const heldById = new Map(rows.map((row) => [row.id, row.companyId]));

  return db.transaction(async (tx) => {
    let created = 0;
    let updated = 0;

    for (const group of groups) {
      let companyId = incumbentCompanyId(group, heldById);

      // A group that already agrees is left alone without a statement of any kind. That is what
      // makes a second run free rather than merely harmless: ingest calls this after every
      // write, and a Catalogue of two thousand companies would otherwise cost two thousand
      // no-op updates a batch.
      if (
        companyId !== null &&
        group.every((id) => heldById.get(id) === companyId)
      ) {
        continue;
      }

      if (companyId === null) {
        const [row] = await tx
          .insert(companies)
          .values({})
          .returning({ id: companies.id });

        // The insert either returns its row or raises; a policy that refused it would have
        // thrown rather than answered nothing.
        companyId = row!.id;
        created += 1;
      }

      // Only the members that are not already pointing at it, so `updated` counts what moved
      // rather than how many rows the statement touched.
      const moved = await tx
        .update(profiles)
        .set({ companyId })
        .where(
          and(
            inArray(profiles.id, [...group]),
            or(isNull(profiles.companyId), ne(profiles.companyId, companyId)),
          ),
        )
        .returning({ id: profiles.id });

      updated += moved.length;
    }

    return { groups: groups.length, created, updated };
  });
}

/**
 * The `company_id` a group already mostly holds, or null where no member holds one. The count
 * decides, and the lowest id breaks a tie, so two halves of a group that were separate companies
 * yesterday settle on one answer rather than on whichever row was read first.
 */
function incumbentCompanyId(
  group: readonly string[],
  heldById: ReadonlyMap<string, string | null>,
): string | null {
  const counts = new Map<string, number>();

  for (const id of group) {
    const companyId = heldById.get(id);

    if (companyId != null) {
      counts.set(companyId, (counts.get(companyId) ?? 0) + 1);
    }
  }

  let winner: string | null = null;
  let winningCount = 0;

  // Sorted, so the tie-break is the lowest id rather than insertion order.
  for (const [companyId, count] of [...counts.entries()].sort(
    ([first], [second]) => first.localeCompare(second),
  )) {
    if (count > winningCount) {
      winner = companyId;
      winningCount = count;
    }
  }

  return winner;
}
