import { identifyingHost } from "./company-identity";
import type { HnPosting } from "./hn-hiring";

/**
 * Which postings in the monthly Hacker News "Who is hiring?" thread are a Company Profile the
 * Catalogue already holds. Pure, and the whole of the matching rule: the reading is
 * `hn-hiring.ts`'s and the writing is `db/hn-hiring.ts`'s. See docs/adr/0037.
 *
 * **Nothing here creates a Company Profile.** A posting that matches nothing is counted and
 * dropped. The thread is free text typed by whoever is hiring, which is good enough to say that
 * a company we already know is hiring and nowhere near good enough to found a company record on
 * — and docs/adr/0002's rule about real data cuts the same way here as everywhere.
 */

/** A Company Profile as matching needs it, read from `profiles`. */
export type HiringMatchProfile = {
  readonly profileId: string;
  /** `profiles.name_key`: the name case-folded with its whitespace collapsed. */
  readonly nameKey: string;
  /** `profiles.website_host`, or null where the Profile states no website. */
  readonly websiteHost: string | null;
};

export type HnPostingMatch = {
  readonly posting: HnPosting;
  readonly profileId: string;
  /** Which of docs/adr/0028's two rules attached it, for the run's own report and its tests. */
  readonly on: "website" | "name";
};

export type HnHiringMatches = {
  readonly matched: readonly HnPostingMatch[];
  /**
   * Postings whose company name matched a Company Profile while the websites disagreed: the
   * posting links one host, the Profile states another. Counted rather than listed, as
   * `matchHostsToProfiles` counts the same case for an Event's hosts — it measures how often a
   * namesake nearly became an Open role, and the names are not the run's business.
   */
  readonly websiteMismatches: number;
  /** Postings that are no Company Profile in the Catalogue. Most of the thread, by design. */
  readonly unmatched: number;
};

/**
 * Attaches each posting to at most one Company Profile, under docs/adr/0028's identity rule:
 *
 * - **by website.** A host the posting links equals the Profile's `website_host`. The strong
 *   rule, and immune to a namesake: two different hosts are never the same company, whatever
 *   the names say.
 * - **by name.** The posting's company name key equals the Profile's `name_key`, and nothing
 *   contradicts it — either the posting links no identifying host at all, or the Profile states
 *   no website host. A name alone still identifies a company nobody stated a website for, which
 *   is docs/adr/0028's own rule 5.
 *
 * Everything else is not a match. A posting that links a host while a name-matched Profile
 * states a different one is the case worth measuring and is counted in `websiteMismatches`: that
 * is exactly where a name-only match would have hung somebody else's roles on a company's card.
 *
 * Where several Company Profiles match one posting — Siblings a Source found twice — it is
 * attached to the lowest `profileId`, deterministically, so two runs of the same thread write
 * the same row. Which Sibling holds it makes no visible difference: `readOpenRoles` reads a
 * company's roles across its Siblings, the collapse docs/adr/0024 and docs/adr/0028 already
 * answer every other surface's version of this question with.
 */
export function matchPostingsToProfiles(
  postings: readonly HnPosting[],
  profiles: readonly HiringMatchProfile[],
): HnHiringMatches {
  const matched: HnPostingMatch[] = [];
  let websiteMismatches = 0;
  let unmatched = 0;

  // Compared the way the identity rules compare a host: lower-cased, a leading `www.` gone, and
  // a platform read as no host at all, so a Profile whose website is its accelerator's directory
  // page cannot match a posting that links the same directory.
  const byHost = new Map<string, HiringMatchProfile[]>();
  const byNameKey = new Map<string, HiringMatchProfile[]>();

  for (const profile of [...profiles].sort((left, right) =>
    left.profileId.localeCompare(right.profileId),
  )) {
    const host = identifyingHost(profile.websiteHost);

    if (host !== null) {
      byHost.set(host, [...(byHost.get(host) ?? []), profile]);
    }

    byNameKey.set(profile.nameKey, [
      ...(byNameKey.get(profile.nameKey) ?? []),
      profile,
    ]);
  }

  for (const posting of postings) {
    const byWebsite = posting.websiteHosts.flatMap(
      (host) => byHost.get(host) ?? [],
    );

    const [website] = byWebsite;
    if (website !== undefined) {
      matched.push({ posting, profileId: website.profileId, on: "website" });
      continue;
    }

    const byName = byNameKey.get(posting.companyNameKey) ?? [];

    if (byName.length === 0) {
      unmatched += 1;
      continue;
    }

    // Where the posting links a host, the only name match left standing is a Company Profile
    // that states no website of its own: the websites of the rest have already disagreed, and
    // two different hosts are never the same company (docs/adr/0028 rule 4).
    const uncontradicted =
      posting.websiteHosts.length > 0
        ? byName.filter(
            (profile) => identifyingHost(profile.websiteHost) === null,
          )
        : byName;

    const [byNameAlone] = uncontradicted;

    if (byNameAlone === undefined) {
      websiteMismatches += 1;
      continue;
    }

    matched.push({ posting, profileId: byNameAlone.profileId, on: "name" });
  }

  return { matched, websiteMismatches, unmatched };
}
