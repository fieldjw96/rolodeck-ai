import type { Sector } from "../../db/profile-input";
import { logLine } from "../observability/log";

/**
 * Raw sector or industry text, as every existing Source states or derives it, mapped onto the
 * twelve-value `Sector` vocabulary `profileInputSchema` now closes over. A lookup table rather
 * than inference at runtime, per the Ticket that introduced it: growing the taxonomy is adding
 * a line with evidence behind it, not tuning a heuristic.
 *
 * Keyed lowercase; matching is exact after trimming and case-folding, deliberately not fuzzy —
 * a near-miss is exactly the kind of silent guess `other` exists to avoid.
 */
const SECTOR_BY_RAW_TEXT: ReadonlyMap<string, Sector> = new Map([
  // ai-ml
  ["artificial intelligence", "ai-ml"],
  ["machine learning", "ai-ml"],
  ["neurotechnology", "ai-ml"],
  ["frontier ai", "ai-ml"],
  ["ai applications", "ai-ml"],
  ["ai infrastructure", "ai-ml"],

  // developer-tools
  ["developer tools", "developer-tools"],
  ["dev tools", "developer-tools"],
  ["open source", "developer-tools"],
  ["no-code software", "developer-tools"],

  // data-infrastructure
  ["data infrastructure", "data-infrastructure"],
  ["fintech infrastructure", "data-infrastructure"],
  ["data & analytics", "data-infrastructure"],
  ["infrastructure", "data-infrastructure"],
  ["data", "data-infrastructure"],

  // saas-enterprise
  ["saas", "saas-enterprise"],
  ["enterprise software", "saas-enterprise"],
  ["productivity software", "saas-enterprise"],
  ["workflow automation", "saas-enterprise"],
  ["productivity", "saas-enterprise"],
  ["marketing", "saas-enterprise"],
  ["enterprise", "saas-enterprise"],
  ["ads", "saas-enterprise"],
  ["b2b", "saas-enterprise"],

  // fintech
  ["fintech", "fintech"],
  ["banking as a service", "fintech"],

  // health-bio
  ["health tech", "health-bio"],
  ["healthcare", "health-bio"],
  ["healthcare & bio", "health-bio"],
  ["health", "health-bio"],
  ["biotech", "health-bio"],

  // security
  ["security & compliance", "security"],
  ["security", "security"],

  // hardware-robotics
  ["robotics", "hardware-robotics"],
  ["autonomous vehicles", "hardware-robotics"],
  ["aerospace", "hardware-robotics"],
  ["augmented reality", "hardware-robotics"],
  ["mobility", "hardware-robotics"],

  // climate-energy
  ["climate technology", "climate-energy"],
  ["climate", "climate-energy"],

  // consumer-marketplace
  ["marketplace", "consumer-marketplace"],
  ["gig economy", "consumer-marketplace"],
  ["community", "consumer-marketplace"],
  ["e-commerce", "consumer-marketplace"],
  ["retailing", "consumer-marketplace"],
  ["consumer", "consumer-marketplace"],

  // vertical-saas
  ["hr technology", "vertical-saas"],
  ["legal technology", "vertical-saas"],
  ["legaltech", "vertical-saas"],
  ["education", "vertical-saas"],
  ["hr", "vertical-saas"],
  ["legal", "vertical-saas"],

  // other, stated explicitly rather than left to the fallback below
  ["nonprofit", "other"],
  // Pear VC states this as a real tag (Ticket #401), and none of the other eleven Sectors fits
  // it, so it joins `nonprofit` as a deliberate `other` rather than an unmapped gap. South Park
  // Commons's own "Deep Tech" companies land on `other` the same way they always have — this
  // only stops them from showing up as unmapped evidence in its weekly summary.
  ["deep tech", "other"],

  // crypto is deliberately not mapped: none of the twelve Sectors fits it, so it falls through
  // to other. `mobile` is deliberately not mapped either: it names a platform, not an
  // industry, so it also falls through to other.
]);

/**
 * Maps one raw value onto the closed `Sector` vocabulary, saying separately whether the table
 * actually covered it — as opposed to mapping it onto `other` on purpose, the way `nonprofit`
 * above does. That distinction is what lets a caller tally real gaps in the taxonomy without
 * also counting a label the table already decided belongs on `other`.
 */
export function mapSector(raw: string): {
  sector: Sector;
  fellThrough: boolean;
} {
  const mapped = SECTOR_BY_RAW_TEXT.get(raw.trim().toLowerCase());

  return mapped === undefined
    ? { sector: "other", fellThrough: true }
    : { sector: mapped, fellThrough: false };
}

/**
 * Maps one Source's raw sector or industry text onto the closed `Sector` vocabulary, falling
 * back to `other` for anything the lookup table does not yet cover.
 *
 * A raw value that lands on `other` is logged with the text itself, so the taxonomy can be
 * grown from evidence — real values ingest actually saw — rather than guesswork. That includes
 * `nonprofit`, which the table maps to `other` on purpose: this log line does not distinguish
 * the two, which is why `mapSector`'s `fellThrough` exists for the caller that needs to.
 */
export function sectorFromRawText(raw: string): Sector {
  const { sector } = mapSector(raw);

  if (sector === "other") {
    logLine({ level: "info", event: "sector_mapped_to_other", raw });
  }

  return sector;
}

/**
 * One parsed record's sector outcome, carried alongside the Profile it produced so a batch can
 * tally what fell through without any module-level mutable state. `mapped` covers both a raw
 * label the table maps onto a real Sector and one it maps onto `other` on purpose
 * (`nonprofit`); `fellThrough` is a label the table does not cover at all; `absent` is a Source
 * that stated no sector, which only `sectorForAbsentTag` (`yc-company-page.ts`) produces today.
 */
export type SectorRecordOutcome =
  | { readonly kind: "mapped" }
  | { readonly kind: "fellThrough"; readonly raw: string }
  | { readonly kind: "absent" };

/**
 * One company Source's run, apart from the mapping itself: the raw labels that fell through to
 * `other`, trimmed and lower-cased the same way the lookup table is keyed, with how many
 * Company Profiles each one produced, and how many Profiles stated no sector at all.
 */
export type SectorFallthrough = {
  readonly unmapped: ReadonlyMap<string, number>;
  readonly absent: number;
};

/**
 * Folds one batch's per-record sector outcomes into the tally its run summary reports. Every
 * call builds its own `Map` and counter — nothing here is shared across batches, so two parses
 * never see each other's counts.
 */
export function tallySectorFallthrough(
  outcomes: Iterable<SectorRecordOutcome>,
): SectorFallthrough {
  const unmapped = new Map<string, number>();
  let absent = 0;

  for (const outcome of outcomes) {
    if (outcome.kind === "fellThrough") {
      const key = outcome.raw.trim().toLowerCase();
      unmapped.set(key, (unmapped.get(key) ?? 0) + 1);
    } else if (outcome.kind === "absent") {
      absent += 1;
    }
  }

  return { unmapped, absent };
}

/**
 * The lines a run summary prints for one Source's `SectorFallthrough`, in the order a Ticket
 * would want to read them: the unmapped labels first, highest count first and alphabetically
 * after that, then how many Profiles stated no sector at all. Nothing at all when there is
 * neither — most runs, most weeks.
 */
export function describeSectorFallthrough(tally: SectorFallthrough): string[] {
  const lines: string[] = [];

  if (tally.unmapped.size > 0) {
    const entries = [...tally.unmapped.entries()].sort(
      ([labelA, countA], [labelB, countB]) =>
        countB - countA || labelA.localeCompare(labelB),
    );

    lines.push(
      `  sector fell through to other: ${entries
        .map(([label, count]) => `${label} (${count})`)
        .join(", ")}`,
    );
  }

  if (tally.absent > 0) {
    lines.push(
      `  ${tally.absent} Profile${tally.absent === 1 ? "" : "s"} stated no sector and were given other.`,
    );
  }

  return lines;
}
