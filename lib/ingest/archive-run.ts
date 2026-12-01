import type { ArchiveReport } from "../../db/ingest";

/**
 * What a run's archiving did, as the line an operator reads in its summary, and nothing at all
 * where it archived nothing — which is most runs. Shared by every Source's summary for the
 * reason `describeSectorFallthrough` is shared: the same fact should read the same way whichever
 * Source reports it.
 *
 * Named counts rather than company names. A run that archives a company says so and does not
 * say which: the exit itself is already in the rejection line above it, which names the company
 * as its own Source spelled it, and repeating it here would say nothing new.
 *
 * `profiles` above `companies` is the Sibling case and is worth seeing: an exit is a fact about
 * a company, so the Sibling another Source wrote is archived with it. See docs/adr/0031 and
 * `archiveExitedCompanies`.
 */
export function describeArchived({
  companies,
  profiles,
}: ArchiveReport): string[] {
  if (companies === 0) {
    return [];
  }

  return [
    `Archived ${companies} ${companies === 1 ? "company" : "companies"} this Source now states ` +
      `has exited, ${profiles} Company ${profiles === 1 ? "Profile" : "Profiles"} in all ` +
      "including Siblings. Nothing was deleted: Keeps, News and Attendances all stay.",
  ];
}
