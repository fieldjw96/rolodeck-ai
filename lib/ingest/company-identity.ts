import { nameKeyOfText } from "./luma-event-hosts";

/**
 * Which Company Profiles are the same company, decided by their websites first and their names
 * second. The whole of docs/adr/0028's rules, as a pure function over rows already read: it
 * fetches nothing, writes nothing, and `db/company-identity.ts` is what spends its answer.
 *
 * It replaces the rule docs/adr/0024 shipped, that Siblings are the rows sharing a `name_key`.
 * That rule both missed companies — Pear's "Cambio AI" and YC's "Cambio" are one company at
 * `cambio.ai` — and merged strangers, which is worse: YC's "Camber" is `camber.health` and
 * Pear's is `cambercloud.com`, and under one `name_key` a Keep on either answered for both.
 */

/**
 * One Company Profile as the identity rules read it. Four of the five fields the rules compare
 * come straight off `profiles`; `founderNames` is `founders` reduced to the names, because a
 * shared Founder is the one thing that can tell two namesakes apart when neither states a
 * website.
 */
export type CompanyIdentityRow = {
  readonly id: string;
  readonly name: string;
  readonly nameKey: string;
  /** `profiles.website_host`: the host of `website`, or null where the Source stated none. */
  readonly websiteHost: string | null;
  readonly location: string | null;
  readonly founderNames: readonly string[];
};

/** Why two rows are a pair a human should look at rather than a pair the rules joined. */
export type ProbableReason =
  | "same-host-different-name"
  | "same-name-different-city"
  | "same-name-ambiguous-host";

/**
 * Two Company Profiles the rules deliberately left apart, and why. Carried by id alone: the
 * report has the rows, so repeating their names and hosts here would be a second copy of the
 * same facts, able to disagree with the first.
 */
export type ProbablePair = {
  readonly reason: ProbableReason;
  /** The two ids, the lower first, so the pair reads the same whatever order the rows arrived. */
  readonly ids: readonly [string, string];
};

/**
 * The rule that joined a pair, in the order the rules are applied: a shared website host, or a
 * shared name backed by a city, a Founder, or nothing more than one side stating no place.
 */
export type JoinRule = "host" | "name+city" | "name+founder" | "name-only";

/** One join the rules made, so the report can count groups by what joined them. */
export type CompanyJoin = {
  readonly rule: JoinRule;
  readonly ids: readonly [string, string];
};

export type CompanyResolution = {
  /**
   * Every row's id, partitioned: one group per company, each sorted, the groups ordered by
   * their first id. A row nothing joined is a group of one, because every Company Profile has a
   * Company — `assignCompanyIds` writes a `company_id` onto all of them.
   */
  readonly groups: readonly string[][];
  readonly probable: readonly ProbablePair[];
  /**
   * The pairwise joins behind `groups`. Not needed to assign a `company_id`, and the whole of
   * what `npm run report:duplicates` counts group sizes by: "joined by a shared host" and
   * "joined by a shared name and nothing else" are worth telling apart when reading how much of
   * the Catalogue these rules are holding together.
   */
  readonly joins: readonly CompanyJoin[];
};

/**
 * Hosts that are not an identity. A Source that links its own directory page rather than the
 * company's site states nothing about which company a row is — treating `pear.vc` as an identity
 * would make one company out of a whole portfolio — and neither does a social profile, a code
 * host, a blogging platform or a site builder's free subdomain.
 *
 * The accelerators' own sites are here for that reason and not because they are Sources: a
 * Source that stops linking its own pages stops appearing in `website_host` and nothing here
 * needs changing. See docs/adr/0028.
 */
export const NON_COMPANY_HOSTS: readonly string[] = [
  "pear.vc",
  "speedrun.a16z.com",
  "afore.vc",
  "ycombinator.com",
  "linkedin.com",
  "x.com",
  "twitter.com",
  "github.com",
  "medium.com",
  "substack.com",
  "notion.site",
  "vercel.app",
  "wixsite.com",
  "webflow.io",
  "carrd.co",
  "sites.google.com",
  "angel.co",
  "wellfound.com",
  "crunchbase.com",
  "producthunt.com",
];

/**
 * The five of those whose subdomains are the platform too: `acme.vercel.app` is a deployment and
 * `acme.notion.site` is a page, neither of which is a domain a company owns. The other hosts are
 * matched exactly, so a company that really does live at a subdomain of its own is unaffected.
 */
const PLATFORM_SUFFIXES: readonly string[] = [
  "vercel.app",
  "notion.site",
  "wixsite.com",
  "webflow.io",
  "carrd.co",
];

/**
 * The host as the rules compare it: lower-cased with a leading `www.` gone, which is what
 * `profiles.website_host` already stores, and null where it is a platform rather than a company.
 */
export function identifyingHost(websiteHost: string | null): string | null {
  const host = websiteHost
    ?.trim()
    .toLowerCase()
    .replace(/^www\./, "");

  if (host === undefined || host.length === 0) {
    return null;
  }

  if (NON_COMPANY_HOSTS.includes(host)) {
    return null;
  }

  return PLATFORM_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`))
    ? null
    : host;
}

/** The trailing words a company's name carries without them being part of it. */
const TRAILING_TOKENS: readonly string[] = [
  "ai",
  "labs",
  "inc",
  "hq",
  "co",
  "technologies",
];

/**
 * A `name_key` reduced to what two Sources spelling one company differently still share: its
 * words, with punctuation and spacing gone and a trailing `ai`, `labs`, `inc`, `hq`, `co` or
 * `technologies` dropped. "cambio ai" and "cambio" both reduce to `cambio`; "prohost ai" reduces
 * to `prohost`, which is a prefix of "prohostai".
 *
 * Never reduced to nothing: a company actually called "AI" keeps its one token, because dropping
 * it would make it compatible with every name there is.
 */
export function reducedNameForm(nameKey: string): string {
  const tokens = nameKey
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1]!;
    if (!TRAILING_TOKENS.includes(last)) break;
    tokens.pop();
  }

  return tokens.join("");
}

/**
 * Whether two names could be the same company's: their reduced forms are equal, or one is a
 * prefix of the other. The prefix half is what joins "Cambio" to "Cambio AI" when the suffix is
 * glued on — "cambioai" — rather than written as a word of its own.
 *
 * Nothing fuzzier than that, per docs/adr/0028: no edit distance and no embeddings. Two names
 * only ever meet this test alongside a shared website host, which is what makes a prefix safe
 * enough to act on.
 */
export function namesAreCompatible(
  firstNameKey: string,
  secondNameKey: string,
): boolean {
  const first = reducedNameForm(firstNameKey);
  const second = reducedNameForm(secondNameKey);

  if (first.length === 0 || second.length === 0) {
    return false;
  }

  return first.startsWith(second) || second.startsWith(first);
}

/**
 * A location's city as `cityOf` and `locationCity` read it: the text before the first comma,
 * trimmed and case-folded. Null where the Source stated no location at all, which rule 5 treats
 * as "not a different city" rather than as a city of its own.
 */
function cityOfLocation(location: string | null): string | null {
  const stated = location?.trim();

  if (stated === undefined || stated.length === 0) {
    return null;
  }

  return stated.split(",")[0]!.trim().toLowerCase() || null;
}

function sharesFounder(
  first: CompanyIdentityRow,
  second: CompanyIdentityRow,
): boolean {
  const names = new Set(second.founderNames.map(nameKeyOfText));
  return first.founderNames.some((name) => names.has(nameKeyOfText(name)));
}

/**
 * Union-find over row ids, the lowest id in a group always its root so the answer is stable.
 *
 * Rule 4 lives here rather than at a call site, as an invariant of the structure: a group
 * remembers the one identifying host its members state, and a union of two groups stating
 * different hosts is refused. Checking the rule pair by pair was not enough — three rows named
 * "Camber", two stating hosts and a third stating none, each pair of which passes the rules, would
 * have been joined into one company through the hostless row, which is the merge this whole file
 * exists to prevent.
 */
class Groups {
  private readonly parents = new Map<string, string>();
  /** A root's identifying host, where any member of its group states one. */
  private readonly hosts = new Map<string, string>();

  add(id: string, host: string | null): void {
    if (!this.parents.has(id)) {
      this.parents.set(id, id);

      if (host !== null) {
        this.hosts.set(id, host);
      }
    }
  }

  /** The identifying host of `id`'s group, or null where no member of it states one. */
  hostOf(id: string): string | null {
    return this.hosts.get(this.find(id)) ?? null;
  }

  find(id: string): string {
    const parent = this.parents.get(id) ?? id;

    if (parent === id) {
      return id;
    }

    const root = this.find(parent);
    this.parents.set(id, root);
    return root;
  }

  /**
   * Joins two groups, or refuses: false where the two state different identifying hosts, which
   * rule 4 says are two companies however much their names agree.
   */
  union(first: string, second: string): boolean {
    const a = this.find(first);
    const b = this.find(second);

    if (a === b) {
      return true;
    }

    const hostA = this.hosts.get(a) ?? null;
    const hostB = this.hosts.get(b) ?? null;

    if (hostA !== null && hostB !== null && hostA !== hostB) {
      return false;
    }

    // The lower id wins, so a group's root depends on its members and not on the order the
    // unions happened in.
    const root = a < b ? a : b;
    const merged = a < b ? b : a;
    const host = hostA ?? hostB;

    this.parents.set(merged, root);
    this.hosts.delete(merged);

    if (host !== null) {
      this.hosts.set(root, host);
    }

    return true;
  }

  partition(): string[][] {
    const groups = new Map<string, string[]>();

    for (const id of this.parents.keys()) {
      const root = this.find(id);
      const group = groups.get(root) ?? [];
      group.push(id);
      groups.set(root, group);
    }

    return [...groups.values()]
      .map((group) => [...group].sort())
      .sort((first, second) => first[0]!.localeCompare(second[0]!));
  }
}

const byId = (first: CompanyIdentityRow, second: CompanyIdentityRow) =>
  first.id < second.id ? -1 : first.id > second.id ? 1 : 0;

/** Every unordered pair of `rows`, in id order, so two shuffles enumerate the same pairs. */
function* pairs(
  rows: readonly CompanyIdentityRow[],
): Generator<readonly [CompanyIdentityRow, CompanyIdentityRow]> {
  const ordered = [...rows].sort(byId);

  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      yield [ordered[i]!, ordered[j]!];
    }
  }
}

function groupBy(
  rows: readonly CompanyIdentityRow[],
  key: (row: CompanyIdentityRow) => string | null,
): CompanyIdentityRow[][] {
  const buckets = new Map<string, CompanyIdentityRow[]>();

  for (const row of rows) {
    const bucket = key(row);

    if (bucket === null) {
      continue;
    }

    buckets.set(bucket, [...(buckets.get(bucket) ?? []), row]);
  }

  return [...buckets.entries()]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([, bucket]) => bucket)
    .filter((bucket) => bucket.length > 1);
}

/**
 * Which of `rows` are the same company. Deterministic: the same rows in any order give the same
 * groups, the same joins and the same probable pairs, because every pair is enumerated in id
 * order and a group's root is always its lowest id. `db/company-identity.test.ts` shuffles the
 * fixture twenty times and holds it to that.
 *
 * The rules, in the order docs/adr/0028 states them:
 *
 * 1. A platform host is not an identity (`identifyingHost`).
 * 2. The same host and compatible names are one company.
 * 3. The same host and incompatible names are two, reported as `same-host-different-name`.
 * 4. Two different hosts are never one company, whatever the names say. Held of whole groups and
 *    not merely of pairs: a row stating no website cannot join two namesakes that state different
 *    hosts, and a pair rule 5 would otherwise join across that line is reported as
 *    `same-name-ambiguous-host`.
 * 5. The same `name_key` with at most one host stated is one company where the city or a Founder
 *    agrees, or where either side states no place; two stated cities that differ, with no Founder
 *    shared, are reported as `same-name-different-city`.
 */
export function resolveCompanies(
  rows: readonly CompanyIdentityRow[],
): CompanyResolution {
  const groups = new Groups();
  const joins: CompanyJoin[] = [];
  const probable: ProbablePair[] = [];

  for (const row of rows) {
    groups.add(row.id, identifyingHost(row.websiteHost));
  }

  /** Joins a pair, or answers false where rule 4 refuses it: the hosts of the two groups differ. */
  const join = (
    rule: JoinRule,
    first: CompanyIdentityRow,
    second: CompanyIdentityRow,
  ): boolean => {
    if (!groups.union(first.id, second.id)) {
      return false;
    }

    joins.push({ rule, ids: [first.id, second.id] });
    return true;
  };

  const report = (
    reason: ProbableReason,
    first: CompanyIdentityRow,
    second: CompanyIdentityRow,
  ) => {
    probable.push({ reason, ids: [first.id, second.id] });
  };

  // Rules 1 to 3: the website first, because a host is a claim about which company this is and a
  // name is only a claim about what it is called.
  for (const bucket of groupBy(rows, (row) =>
    identifyingHost(row.websiteHost),
  )) {
    for (const [first, second] of pairs(bucket)) {
      if (namesAreCompatible(first.nameKey, second.nameKey)) {
        join("host", first, second);
      } else {
        report("same-host-different-name", first, second);
      }
    }
  }

  // Rules 4 and 5: the name, for the rows a website cannot separate. A pair that both state a
  // host is finished with — either the host joined them above, or they are two companies and no
  // agreement about the name can make them one.
  for (const bucket of groupBy(rows, (row) => row.nameKey)) {
    // Every join the name would make, collected before any of them is made. Whether a row that
    // states no website may be joined to a namesake that states one is not a fact about that
    // pair alone: a row the name matches at two different hosts is a row the rules cannot place,
    // and finding that out needs the other candidates first.
    const candidates: {
      readonly rule: JoinRule;
      readonly first: CompanyIdentityRow;
      readonly second: CompanyIdentityRow;
    }[] = [];

    for (const [first, second] of pairs(bucket)) {
      if (
        groups.hostOf(first.id) !== null &&
        groups.hostOf(second.id) !== null
      ) {
        continue;
      }

      const firstCity = cityOfLocation(first.location);
      const secondCity = cityOfLocation(second.location);

      if (firstCity !== null && firstCity === secondCity) {
        candidates.push({ rule: "name+city", first, second });
      } else if (sharesFounder(first, second)) {
        candidates.push({ rule: "name+founder", first, second });
      } else if (firstCity === null || secondCity === null) {
        candidates.push({ rule: "name-only", first, second });
      } else {
        report("same-name-different-city", first, second);
      }
    }

    // The hosts each row's candidates would place it at. Two of them and the row is a namesake of
    // two different companies: it is joined to neither and both pairs are reported, rather than
    // the rules settling which company it belongs to by whichever id happened to be lower.
    const hostsByRow = new Map<string, Set<string>>();

    const claim = (id: string, host: string | null) => {
      if (host === null) {
        return;
      }

      const claimed = hostsByRow.get(id) ?? new Set<string>();
      claimed.add(host);
      hostsByRow.set(id, claimed);
    };

    for (const { first, second } of candidates) {
      claim(first.id, groups.hostOf(second.id));
      claim(second.id, groups.hostOf(first.id));
    }

    const ambiguous = (id: string) => (hostsByRow.get(id)?.size ?? 0) > 1;

    for (const { rule, first, second } of candidates) {
      // Only a join that would place an undecidable row at one of its hosts is refused here. Two
      // rows that both state no website are as joinable as any other namesakes, whatever either
      // of them is also a namesake of.
      const placesFirst =
        ambiguous(first.id) && groups.hostOf(second.id) !== null;
      const placesSecond =
        ambiguous(second.id) && groups.hostOf(first.id) !== null;

      // `join` refuses the rest: a chain of name joins that would carry one group's host into
      // another's, which no single pair in it states.
      if (placesFirst || placesSecond || !join(rule, first, second)) {
        report("same-name-ambiguous-host", first, second);
      }
    }
  }

  return {
    groups: groups.partition(),
    joins,
    probable,
  };
}

/**
 * The rule a whole group was joined by, for counting: the strongest rule among its joins, where
 * a shared host is stronger than a shared city, a city stronger than a Founder, and a Founder
 * stronger than a name alone. Null for a group of one, which no rule joined.
 */
export function joinRuleOfGroup(
  group: readonly string[],
  joins: readonly CompanyJoin[],
): JoinRule | null {
  const members = new Set(group);
  const order: readonly JoinRule[] = [
    "host",
    "name+city",
    "name+founder",
    "name-only",
  ];
  const rules = new Set(
    joins
      .filter((entry) => members.has(entry.ids[0]) && members.has(entry.ids[1]))
      .map((entry) => entry.rule),
  );

  return order.find((rule) => rules.has(rule)) ?? null;
}
