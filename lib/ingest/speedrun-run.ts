import type { Database } from "../../db/connection";
import { persistProfiles, type IngestReport } from "../../db/ingest";
import type { AcceleratorClient } from "./accelerator-fetch";
import { wroteNothing } from "./form-d-run";
import { toProfileProvenance, type ScrapedProfile } from "./scraped-profile";
import {
  describeSectorFallthrough,
  tallySectorFallthrough,
  type SectorFallthrough,
  type SectorRecordOutcome,
} from "./sector";
import {
  parseSpeedrunCompany,
  parseSpeedrunList,
  speedrunCompanyUrl,
  SPEEDRUN_LIST_URL,
  SPEEDRUN_SOURCE,
} from "./speedrun";

/**
 * Everything `scripts/ingest-speedrun.ts` does that is worth testing: discover, fetch, parse,
 * write. The script itself is argv in, stdout out, and an exit code — the same split
 * `yc-run.ts` makes for Y Combinator.
 */

/** One company page that did not become a Profile, and the slug it came from. */
export type SpeedrunPageFailure =
  | { readonly kind: "fetch"; readonly slug: string; readonly reason: string }
  | {
      readonly kind: "parse";
      readonly slug: string;
      /** The field `parseSpeedrunCompany` stopped on. */
      readonly field: string;
      readonly reason: string;
    };

export type SpeedrunPageBatch = {
  readonly profiles: readonly ScrapedProfile[];
  readonly failures: readonly SpeedrunPageFailure[];
  readonly fallthrough: SectorFallthrough;
};

/**
 * Fetches and parses each company page in turn, through the same accelerator client South Park
 * Commons and AngelPad use: speedrun needs nothing of its own beyond one request a second to one
 * host. A page that will not fetch, or that `parseSpeedrunCompany` rejects, is counted with its
 * slug and carried on past: one dead company page should cost one Profile, not the run.
 */
export async function fetchSpeedrunProfiles(
  client: AcceleratorClient,
  slugs: readonly string[],
  capturedAt: string,
): Promise<SpeedrunPageBatch> {
  const profiles: ScrapedProfile[] = [];
  const failures: SpeedrunPageFailure[] = [];
  const sectorOutcomes: SectorRecordOutcome[] = [];

  for (const slug of slugs) {
    const url = speedrunCompanyUrl(slug);
    let html: string;

    try {
      html = (await client.get(url)).html;
    } catch (error) {
      failures.push({
        kind: "fetch",
        slug,
        reason: error instanceof Error ? error.message : "unknown",
      });
      continue;
    }

    const result = parseSpeedrunCompany(html, { sourceUrl: url, capturedAt });

    if (result.success) {
      profiles.push(result.profile);
      sectorOutcomes.push(result.sectorOutcome);
    } else {
      failures.push({
        kind: "parse",
        slug,
        field: result.rejection.field,
        reason: result.rejection.reason,
      });
    }
  }

  return {
    profiles,
    failures,
    fallthrough: tallySectorFallthrough(sectorOutcomes),
  };
}

/** Writes a batch through the one write path every Source shares, under this Source's slug. */
export function persistSpeedrunProfiles(
  db: Database,
  profiles: readonly ScrapedProfile[],
): Promise<IngestReport> {
  return persistProfiles(db, {
    source: SPEEDRUN_SOURCE,
    candidates: profiles.map((profile) => ({
      input: profile.input,
      provenance: toProfileProvenance(profile.attribution),
    })),
  });
}

export type SpeedrunRun = {
  readonly slugs: readonly string[];
  readonly batch: SpeedrunPageBatch;
  readonly report: IngestReport;
};

/**
 * One whole run: the list once, then every company page it names.
 *
 * A list page that cannot be read throws, via `parseSpeedrunList`, so the run fails before a
 * single company page is requested — the same judgement `yc-run.ts` makes about YC's sitemap.
 */
export async function runSpeedrunIngest(
  client: AcceleratorClient,
  db: Database,
  capturedAt: string,
): Promise<SpeedrunRun> {
  const listPage = await client.get(SPEEDRUN_LIST_URL);
  const slugs = parseSpeedrunList(listPage.html);
  const batch = await fetchSpeedrunProfiles(client, slugs, capturedAt);
  const report = await persistSpeedrunProfiles(db, batch.profiles);

  return { slugs, batch, report };
}

/**
 * Why the run should fail, or undefined when it should not. A list that parsed to zero slugs,
 * and every company page failing, are each named on their own — the two ways the Ticket asks
 * this Source to fail loudly — before falling back to the rule every company Source shares:
 * a run that fetched pages fine but wrote nothing still fails. See `wroteNothing`.
 */
export function speedrunRunFailure({
  slugs,
  batch,
  report,
}: SpeedrunRun): string | undefined {
  if (slugs.length === 0) {
    return (
      "The speedrun companies list parsed to zero slugs. Either the list page has changed " +
      "shape, or speedrun's own list is genuinely empty."
    );
  }

  if (batch.profiles.length === 0) {
    return (
      `Every one of the ${slugs.length} speedrun company pages this run fetched failed. ` +
      "Either speedrun is refusing this client or its pages changed shape — the failures " +
      "above name the field each one stopped on."
    );
  }

  if (wroteNothing(report)) {
    return (
      "This run wrote no Profiles at all. Check the rejections above: a page that parses but " +
      "cannot be written is a Profile shape the parser no longer agrees with."
    );
  }

  return undefined;
}

/** What the run did, in the order an operator wants to read it. */
export function summariseSpeedrunRun({
  slugs,
  batch,
  report,
}: SpeedrunRun): string {
  const lines = [
    `Read ${slugs.length} slugs from the speedrun companies list.`,
    `Parsed ${batch.profiles.length}, failed ${batch.failures.length}.`,
  ];

  lines.push(...describeSectorFallthrough(batch.fallthrough));

  // Named, not counted: a rising number against one field is how a page that has quietly
  // changed shape announces itself.
  for (const failure of batch.failures) {
    lines.push(
      failure.kind === "fetch"
        ? `  ${failure.slug} could not be fetched: ${failure.reason}`
        : `  ${failure.slug} rejected on ${failure.field}: ${failure.reason}`,
    );
  }

  lines.push(
    `Wrote ${report.inserted} new Profiles and updated ${report.updated}.`,
  );

  for (const rejection of report.rejections) {
    lines.push(`  rejected on ${rejection.field}: ${rejection.reason}`);
  }

  return lines.join("\n");
}
