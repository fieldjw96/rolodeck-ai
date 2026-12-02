import type { ArchiveReport, IngestReport } from "../../db/ingest";
import type { IngestRejection } from "../../db/profile-input";
import { describeArchived } from "./archive-run";
import { describeSectorFallthrough, type SectorFallthrough } from "./sector";

/**
 * Everything `scripts/ingest-accelerator-batches.ts` does that is worth testing about its own
 * output. Moved here, out of the script, so it can be unit-tested the way every other Source's
 * summary is — see `lib/ingest/yc-run.ts`'s `summariseYcRun` and `lib/ingest/form-d-run.ts`'s
 * `summariseRun`.
 *
 * One Source at a time: the script calls this once per batch, so one Source's fallthrough lines
 * never mix with the other's.
 */
export function summariseAcceleratorSource(
  source: string,
  parsedRejections: readonly IngestRejection[],
  fallthrough: SectorFallthrough,
  report: IngestReport,
  archived: ArchiveReport,
): string {
  const lines = [
    `${source}: wrote ${report.inserted} new Profiles and updated ${report.updated}.`,
    ...describeSectorFallthrough(fallthrough),
  ];

  for (const rejection of [...parsedRejections, ...report.rejections]) {
    lines.push(`  rejected on ${rejection.field}: ${rejection.reason}`);
  }

  // After the rejections, which already name the exited company as its own Source spelled it:
  // this line says how many of those the Catalogue already held, and so archived. See
  // docs/adr/0031.
  lines.push(...describeArchived(archived).map((line) => `  ${line}`));

  return lines.join("\n");
}
