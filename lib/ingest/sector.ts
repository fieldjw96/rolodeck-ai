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
  ["generative ai", "ai-ml"], // 437 YC page-visits, Nov 2026
  ["ai", "ai-ml"], // 216 YC page-visits, Nov 2026
  ["aiops", "ai-ml"], // 159 YC page-visits, Nov 2026
  ["reinforcement learning", "ai-ml"], // 135 YC page-visits, Nov 2026
  ["deep learning", "ai-ml"], // 93 YC page-visits, Nov 2026
  ["computer vision", "ai-ml"], // 41 YC page-visits, Nov 2026
  ["swarm ai", "ai-ml"], // 13 YC page-visits, Nov 2026

  // developer-tools
  ["developer tools", "developer-tools"],
  ["dev tools", "developer-tools"],
  ["open source", "developer-tools"],
  ["no-code software", "developer-tools"],
  ["api", "developer-tools"], // 23 YC page-visits, Nov 2026
  ["devops", "developer-tools"], // 16 YC page-visits, Nov 2026

  // data-infrastructure
  ["data infrastructure", "data-infrastructure"],
  ["fintech infrastructure", "data-infrastructure"],
  ["data & analytics", "data-infrastructure"],
  ["infrastructure", "data-infrastructure"],
  ["data", "data-infrastructure"],
  ["analytics", "data-infrastructure"], // 110 YC page-visits, Nov 2026
  ["cloud computing", "data-infrastructure"], // 32 YC page-visits, Nov 2026
  ["data engineering", "data-infrastructure"], // 12 YC page-visits, Nov 2026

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
  ["sales", "saas-enterprise"], // 81 YC page-visits, Nov 2026
  ["customer success", "saas-enterprise"], // 36 YC page-visits, Nov 2026
  ["robotic process automation", "saas-enterprise"], // 24 YC page-visits, Nov 2026
  ["advertising", "saas-enterprise"], // 17 YC page-visits, Nov 2026

  // fintech
  ["fintech", "fintech"],
  ["banking as a service", "fintech"],
  ["finance", "fintech"], // 51 YC page-visits, Nov 2026
  ["payments", "fintech"], // 25 YC page-visits, Nov 2026
  ["insurance", "fintech"], // 20 YC page-visits, Nov 2026
  ["insurtech", "fintech"], // Afore's own tag, Nov 2026

  // health-bio
  ["health tech", "health-bio"],
  ["healthcare", "health-bio"],
  ["healthcare & bio", "health-bio"],
  ["health", "health-bio"],
  ["consumer health services", "health-bio"], // 149 YC page-visits, Nov 2026
  ["ai-powered drug discovery", "health-bio"], // 93 YC page-visits, Nov 2026
  ["biotech", "health-bio"], // 65 YC page-visits, Nov 2026
  ["mental health tech", "health-bio"], // 59 YC page-visits, Nov 2026
  ["medical devices", "health-bio"], // 35 YC page-visits, Nov 2026
  ["synthetic biology", "health-bio"], // 25 YC page-visits, Nov 2026
  ["digital health", "health-bio"], // 24 YC page-visits, Nov 2026
  ["gene therapy", "health-bio"], // 19 YC page-visits, Nov 2026
  ["anti-aging", "health-bio"], // 14 YC page-visits, Nov 2026

  // security
  ["security & compliance", "security"],
  ["security", "security"],
  ["devsecops", "security"], // 32 YC page-visits, Nov 2026
  ["cybersecurity", "security"], // 20 YC page-visits, Nov 2026
  ["privacy", "security"], // 13 YC page-visits, Nov 2026

  // hardware-robotics
  ["robotics", "hardware-robotics"],
  ["autonomous vehicles", "hardware-robotics"],
  ["aerospace", "hardware-robotics"],
  ["augmented reality", "hardware-robotics"],
  ["mobility", "hardware-robotics"],
  ["hardware", "hardware-robotics"], // 219 YC page-visits, Nov 2026
  ["space exploration", "hardware-robotics"], // 39 YC page-visits, Nov 2026
  ["autonomous trucking", "hardware-robotics"], // 21 YC page-visits, Nov 2026
  ["food service robots & machines", "hardware-robotics"], // 18 YC page-visits, Nov 2026
  ["airplanes", "hardware-robotics"], // 16 YC page-visits, Nov 2026
  ["autonomous delivery", "hardware-robotics"], // 13 YC page-visits, Nov 2026
  ["iot", "hardware-robotics"], // 12 YC page-visits, Nov 2026
  ["drones", "hardware-robotics"], // 11 YC page-visits, Nov 2026
  ["satellites", "hardware-robotics"], // 10 YC page-visits, Nov 2026

  // climate-energy
  ["climate technology", "climate-energy"],
  ["climate", "climate-energy"],
  ["energy storage", "climate-energy"], // 40 YC page-visits, Nov 2026
  ["energy", "climate-energy"], // 32 YC page-visits, Nov 2026
  ["hydrogen energy", "climate-energy"], // 30 YC page-visits, Nov 2026
  ["solar power", "climate-energy"], // 28 YC page-visits, Nov 2026
  ["carbon capture and removal", "climate-energy"], // 12 YC page-visits, Nov 2026

  // consumer-marketplace
  ["marketplace", "consumer-marketplace"],
  ["gig economy", "consumer-marketplace"],
  ["community", "consumer-marketplace"],
  ["e-commerce", "consumer-marketplace"],
  ["retailing", "consumer-marketplace"],
  ["consumer", "consumer-marketplace"],
  ["gaming", "consumer-marketplace"], // 73 YC page-visits, Nov 2026
  ["grocery", "consumer-marketplace"], // 33 YC page-visits, Nov 2026
  ["social", "consumer-marketplace"], // 23 YC page-visits, Nov 2026
  ["travel", "consumer-marketplace"], // 19 YC page-visits, Nov 2026
  ["beauty", "consumer-marketplace"], // 14 YC page-visits, Nov 2026
  ["delivery", "consumer-marketplace"], // 13 YC page-visits, Nov 2026
  ["entertainment", "consumer-marketplace"], // 13 YC page-visits, Nov 2026
  ["music", "consumer-marketplace"], // 13 YC page-visits, Nov 2026

  // vertical-saas
  ["hr technology", "vertical-saas"],
  ["legal technology", "vertical-saas"],
  ["legaltech", "vertical-saas"],
  ["education", "vertical-saas"],
  ["hr", "vertical-saas"],
  ["legal", "vertical-saas"],
  ["ai-enhanced learning", "vertical-saas"], // 71 YC page-visits, Nov 2026
  ["construction", "vertical-saas"], // 61 YC page-visits, Nov 2026
  ["govtech", "vertical-saas"], // 59 YC page-visits, Nov 2026
  ["real estate", "vertical-saas"], // 43 YC page-visits, Nov 2026
  ["recruiting", "vertical-saas"], // 19 YC page-visits, Nov 2026
  ["elearning", "vertical-saas"], // 15 YC page-visits, Nov 2026
  ["human resources", "vertical-saas"], // 15 YC page-visits, Nov 2026
  ["warehouse management tech", "vertical-saas"], // 17 YC page-visits, Nov 2026
  ["proptech", "vertical-saas"], // 14 YC page-visits, Nov 2026
  ["restaurant tech", "vertical-saas"], // 11 YC page-visits, Nov 2026

  // other, stated explicitly rather than left to the fallback below
  ["nonprofit", "other"],
  // Pear VC states this as a real tag (Ticket #401), and none of the other eleven Sectors fits
  // it, so it joins `nonprofit` as a deliberate `other` rather than an unmapped gap. South Park
  // Commons's own "Deep Tech" companies land on `other` the same way they always have — this
  // only stops them from showing up as unmapped evidence in its weekly summary.
  ["deep tech", "other"],

  // a16z speedrun's own industries (lib/ingest/speedrun.ts), every one of the 42 the list
  // fixture's own `options.industries` states that is not already covered above. Several read
  // like a YC tag joined to a second word by a slash; those are kept as speedrun states them,
  // as one key, rather than split. "ai", "cybersecurity" and "insurtech" are already mapped
  // above.
  ["adtech / marketing tech", "saas-enterprise"],
  ["ai agents", "ai-ml"],
  ["ai generative media", "ai-ml"],
  ["ai infra", "ai-ml"], // AI's own infrastructure, not infrastructure generally.
  ["ai models / research", "ai-ml"],
  ["ai voice", "ai-ml"],
  ["biotech / pharma", "health-bio"],
  ["climate / energy", "climate-energy"],
  ["commerce / marketplaces", "consumer-marketplace"],
  ["construction tech", "vertical-saas"],
  ["dev tools & devops", "developer-tools"],
  ["edtech", "vertical-saas"],
  ["enterprise/infra", "data-infrastructure"],
  ["enterprise saas", "saas-enterprise"],
  ["food / agtech", "vertical-saas"],
  ["future of work", "saas-enterprise"],
  ["gov tech / defense", "vertical-saas"],
  ["hr tech / talent", "vertical-saas"],
  ["infra", "data-infrastructure"],
  ["legal tech", "vertical-saas"],
  ["manufacturing / industrials", "hardware-robotics"],
  ["media / entertainment / creator economy", "consumer-marketplace"],
  ["real estate / prop tech", "vertical-saas"],
  ["sales / gtm", "saas-enterprise"],
  ["space tech", "hardware-robotics"],
  ["sports tech", "consumer-marketplace"],
  ["supply chain / logistics", "vertical-saas"],
  ["transportation / mobility", "hardware-robotics"],
  ["travel / hospitality", "consumer-marketplace"],

  // Berkeley SkyDeck's own sector labels (lib/ingest/skydeck.ts, Ticket #536), read off
  // `.demo_day_item_country` after the country and its dash, several of which are a YC-style
  // slash-separated list `sectorFromTags` already walks. "chip", "hardware", "enterprise",
  // "construction", "climate", "real estate" and "edtech" above already catch most of those
  // lists' later parts; these are the labels, or first list entries, that needed their own key.
  ["ai infrastructure & tooling", "ai-ml"],
  ["applied ai", "ai-ml"],
  ["physical ai", "hardware-robotics"], // robots and sensors, not the model itself.
  ["advanced compute", "hardware-robotics"], // AI-scale compute hardware, Ludwig Computing's own term.
  ["industrial robotics", "hardware-robotics"],
  ["industrial tech & robotics", "hardware-robotics"],
  ["b2b software", "saas-enterprise"],
  ["b2smb software", "saas-enterprise"],
  ["smb saas", "saas-enterprise"],
  ["life science", "health-bio"],
  ["med device", "health-bio"],
  ["medical device", "health-bio"],
  ["climate tech", "climate-energy"],
  ["greentech", "climate-energy"], // first part of "GreenTech/Sustainability Tech".
  ["travel tech", "consumer-marketplace"],
  ["security tech", "security"],
  ["agtech", "vertical-saas"],
  ["foodtech", "vertical-saas"],
  ["hr tech", "vertical-saas"],
  ["property", "vertical-saas"], // first part of "Property/Real Estate Tech".
  // El Dorado's own stablecoin cross-border payments is what "P2P Software" names here; the
  // label describes the mechanism, not fintech as an industry, but nothing else on this page
  // states the industry at all.
  ["p2p software", "fintech"],
  // A spelling without SkyDeck's usual space, next to "deep tech" above: the same deliberate
  // `other`, not a second gap to grow the table from.
  ["deeptech", "other"],
  // Batch 16's own capture of El Dorado pastes "FinTech" as `Fin<span ...>Tech</span>`, and
  // `plainVisibleText` inserts a space at that tag boundary on purpose (see its own module
  // comment) — an accurate read of what the markup is, not of what a browser paints with no
  // space either side of an inline `span`. A real gap in this table would be a label nothing
  // here covers; this is one label, split in two by the page's own markup, so it is named rather
  // than left to `skydeck.test.ts` as a second deliberate `other`.
  ["fin tech", "fintech"],

  // deep tech and crypto are deliberately not mapped: none of the twelve Sectors fits them, so
  // they fall through to other. `mobile` and `hard tech` are deliberately not mapped either:
  // they name a platform or a stage descriptor, not an industry, so they also fall through —
  // `sectorFromTags` below is what lets a later, real tag win instead. `crypto / web3` and
  // `defi` are crypto, for the same reason `crypto` itself is left unmapped. Afore's own `Web3`
  // tag falls through for that same reason — `afore.ts` has no second tag to fall back to, so it
  // lands on `other`, which `afore.test.ts` names as deliberate rather than a gap in this table.
  // speedrun's own "B2B", "B2C" and "Blockchain / Crypto" are the same three judgements again,
  // under speedrun's own spelling, and are left unmapped for the same reasons. `b2b` above (not
  // speedrun's own "B2B") is mapped to a real Sector rather than left unmapped the way `mobile`
  // and `hard tech` are, because Pear VC states it as a company's only tag (Ticket #401), where
  // falling through would lose the one sector signal Pear gives — and because `mapSector`
  // lowercases before lookup, that same mapping now also catches Afore's own `B2B` tag.
  // Berkeley SkyDeck's own bare "B2C" is the same judgement again, under SkyDeck's own spelling,
  // left unmapped for the same reason `mobile`, `hard tech` and `crypto` are. Its one entry
  // stating "BioTech, AI/ML" — a comma inside what would otherwise be a slash-separated list —
  // is left unmapped rather than taught to `sectorFromTags`, which only ever splits on `/`:
  // `skydeck.test.ts` names both as deliberate, the way `afore.test.ts` names Afore's own gaps.
  // "Software/Deep Tech" needs no entry of its own: its second part is the existing "deep tech"
  // deliberate `other` above, which is what `sectorFromTags` falls back to.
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
 * that stated no sector, which only `sectorFromTags` produces today.
 */
export type SectorRecordOutcome =
  | { readonly kind: "mapped" }
  | { readonly kind: "fellThrough"; readonly raw: string }
  | { readonly kind: "absent" };

/**
 * Chooses a Sector from a Source's own ordered tags, rather than trusting the first one: a
 * Source's own first tag can be a stage descriptor rather than an industry, such as `Hard
 * Tech`, so reading `tags[0]` alone misses a later tag such as `Fintech` that the table does
 * map. Walks every tag, trimmed and in order, in four steps:
 *
 * 1. Drop blank tags. Nothing left: `other`, outcome `absent` — the Source stated no sector.
 * 2. The first tag `mapSector` maps onto a real Sector wins: `other` is never this step's
 *    answer, because a tag that lands on `other` has not told us an industry.
 * 3. Otherwise, the first tag the table maps onto `other` on purpose (today `nonprofit` and
 *    `deep tech`) settles it: `other`, same as step 2, just naming nothing to grow the table
 *    from.
 * 4. Otherwise every tag fell through. `other`, outcome `fellThrough`, naming the first tag —
 *    the one a reader would expect this company's industry to come from — logged once with
 *    every tag alongside it, rather than once per tag the way `sectorFromRawText` logs.
 *
 * Pure apart from that one log line: unlike `sectorFromRawText`, called once per Source value,
 * this is called once per company, so it logs for itself rather than delegating to that.
 */
export function sectorFromTags(tags: readonly string[]): {
  sector: Sector;
  outcome: SectorRecordOutcome;
} {
  const trimmedTags = tags
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);

  if (trimmedTags.length === 0) {
    return { sector: "other", outcome: { kind: "absent" } };
  }

  for (const tag of trimmedTags) {
    const { sector } = mapSector(tag);
    if (sector !== "other") {
      return { sector, outcome: { kind: "mapped" } };
    }
  }

  for (const tag of trimmedTags) {
    const { sector, fellThrough } = mapSector(tag);
    if (sector === "other" && !fellThrough) {
      return { sector: "other", outcome: { kind: "mapped" } };
    }
  }

  const raw = trimmedTags[0]!;
  logLine({
    level: "info",
    event: "sector_mapped_to_other",
    raw,
    tags: trimmedTags,
  });

  return { sector: "other", outcome: { kind: "fellThrough", raw } };
}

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
