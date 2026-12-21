/**
 * What a Source slug reads as on a card. A Source is a lowercase slug because it is half the
 * Catalogue's write key (docs/adr/0008), and "a16z-speedrun" is not a thing to show a reader, so
 * the Company tab's "Listed by" line looks each one up here.
 *
 * Every slug in the repo has a label, and `source-labels.test.ts` fails if a new Source arrives
 * without one — scanning `scripts/` and `lib/ingest/` rather than trusting this list to be
 * complete. Event Sources are here as well as Company Profile ones: the map is keyed by Source,
 * and which kind of row a Source writes is not something a label should have to know.
 */
export const SOURCE_LABELS: Readonly<Record<string, string>> = {
  ycombinator: "Y Combinator",
  pear: "Pear VC",
  "a16z-speedrun": "a16z speedrun",
  afore: "Afore Capital",
  angelpad: "AngelPad",
  "south-park-commons": "South Park Commons",
  "berkeley-skydeck": "Berkeley SkyDeck",
  // The two Retired Sources (docs/adr/0025). Their rows are still Catalogue, and a Sibling from
  // one is still named on the card that collapses it.
  "sec-form-d": "SEC Form D",
  "show-hn": "Show HN",
  // The seed Source: rows Jack wrote himself rather than a pipeline scraped. Its slug is `jack`
  // for the same reason the Provenance value is.
  jack: "Jack",
  // Event Sources. The Luma calendars are named for what they publish rather than for their
  // slugs, which carry the name each calendar had when it was first read.
  "cerebral-valley-sf": "Cerebral Valley",
  "techmeme-events": "Techmeme",
  "luma-bond-ai-sf": "Bond AI SF",
  "luma-ai-events-sf": "AI Events SF",
  "luma-silicon-valley-ai-hub": "Silicon Valley AI Hub",
  "luma-frontier-tower-sf": "Frontier Tower SF",
  "luma-bay-area-founders-club": "Bay Area Founders Club",
};

/**
 * The words for one Source. A slug with no label reads as itself rather than as nothing: a card
 * naming an unknown Source is better than a card naming none, and the test above is what keeps
 * that from happening quietly.
 */
export function sourceLabel(source: string): string {
  return SOURCE_LABELS[source] ?? source;
}

/** "Pear VC, Y Combinator": every Source that found the company, in label order. */
export function sourceLabels(sources: readonly string[]): string[] {
  return sources
    .map(sourceLabel)
    .sort((first, second) =>
      first.localeCompare(second, "en", { sensitivity: "base" }),
    );
}
