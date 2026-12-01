// @vitest-environment node
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  NON_COMPANY_HOSTS,
  identifyingHost,
  joinRuleOfGroup,
  namesAreCompatible,
  reducedNameForm,
  resolveCompanies,
  type CompanyIdentityRow,
} from "./company-identity";
import { nameKeyOfText, normaliseWebsiteHost } from "./luma-event-hosts";

/**
 * The cases measured on 30 November 2026 across the Sources, as docs/adr/0028 names them: the
 * companies `name_key` missed, the namesakes it merged, and the pairs no rule should decide.
 *
 * Each row is a Company Profile as a Source stated it — the website whole, not reduced — so the
 * host reduction is part of what is under test rather than part of the fixture.
 */
const CASES_PATH = fileURLToPath(
  new URL("../../db/fixtures/company-identity/cases.json", import.meta.url),
);

const caseSchema = z.object({
  case: z.string(),
  outcome: z.enum(["joined", "not-joined", "probable"]),
  rule: z.enum(["host", "name+city", "name+founder", "name-only"]).optional(),
  reason: z
    .enum([
      "same-host-different-name",
      "same-name-different-city",
      "same-name-ambiguous-host",
    ])
    .optional(),
  note: z.string().optional(),
  rows: z.array(
    z.object({
      id: z.string(),
      source: z.string(),
      name: z.string(),
      website: z.string().nullable(),
      location: z.string().nullable(),
      founderNames: z.array(z.string()),
    }),
  ),
});

type IdentityCase = z.infer<typeof caseSchema>;

let cases: IdentityCase[];

/** The fixture's rows as `resolveCompanies` takes them. */
function identityRows(fixture: IdentityCase): CompanyIdentityRow[] {
  return fixture.rows.map((row) => ({
    id: row.id,
    name: row.name,
    nameKey: nameKeyOfText(row.name),
    websiteHost: normaliseWebsiteHost(row.website),
    location: row.location,
    founderNames: row.founderNames,
  }));
}

beforeAll(async () => {
  cases = z
    .array(caseSchema)
    .parse(JSON.parse(await readFile(CASES_PATH, "utf8")));
});

const row = (
  id: string,
  fields: Partial<Omit<CompanyIdentityRow, "id">> & { name: string },
): CompanyIdentityRow => ({
  id,
  name: fields.name,
  nameKey: fields.nameKey ?? nameKeyOfText(fields.name),
  websiteHost: fields.websiteHost ?? null,
  location: fields.location ?? null,
  founderNames: fields.founderNames ?? [],
});

describe("a platform host", () => {
  it("lists the Sources' own sites and the places a company is not", () => {
    for (const host of [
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
    ]) {
      expect(NON_COMPANY_HOSTS).toContain(host);
      expect(identifyingHost(host)).toBeNull();
    }
  });

  it("counts a subdomain of a site builder as the platform itself", () => {
    expect(identifyingHost("acme.vercel.app")).toBeNull();
    expect(identifyingHost("acme.notion.site")).toBeNull();
    expect(identifyingHost("acme.wixsite.com")).toBeNull();
    expect(identifyingHost("acme.webflow.io")).toBeNull();
    expect(identifyingHost("acme.carrd.co")).toBeNull();
  });

  it("leaves a company's own subdomain alone", () => {
    expect(identifyingHost("app.acme.com")).toBe("app.acme.com");
    expect(identifyingHost("WWW.Acme.com")).toBe("acme.com");
    expect(identifyingHost(null)).toBeNull();
  });
});

describe("a name reduced to what identity depends on", () => {
  it("drops spaces, punctuation and a trailing suffix", () => {
    expect(reducedNameForm("cambio ai")).toBe("cambio");
    expect(reducedNameForm("prohost ai")).toBe("prohost");
    expect(reducedNameForm("acme labs, inc.")).toBe("acme");
    expect(reducedNameForm("acme technologies")).toBe("acme");
    expect(reducedNameForm("acme-hq")).toBe("acme");
  });

  it("never reduces a name to nothing", () => {
    expect(reducedNameForm("ai")).toBe("ai");
    expect(reducedNameForm("labs")).toBe("labs");
  });

  it("reads a reduced form that is a prefix of another as compatible", () => {
    expect(namesAreCompatible("cambio", "cambio ai")).toBe(true);
    expect(namesAreCompatible("prohostai", "prohost ai")).toBe(true);
    expect(namesAreCompatible("fieldbook", "flexport")).toBe(false);
    expect(namesAreCompatible("", "flexport")).toBe(false);
  });
});

describe("the cases measured across the Sources", () => {
  it("joins the companies a shared website host identifies", () => {
    for (const fixture of cases.filter((entry) => entry.outcome === "joined")) {
      const rows = identityRows(fixture);
      const { groups, probable, joins } = resolveCompanies(rows);

      expect(groups, fixture.case).toEqual([
        rows.map((entry) => entry.id).sort(),
      ]);
      expect(joinRuleOfGroup(groups[0]!, joins), fixture.case).toBe(
        fixture.rule,
      );
      expect(probable, fixture.case).toEqual([]);
    }
  });

  it("leaves two companies apart, and says nothing about them", () => {
    for (const fixture of cases.filter(
      (entry) => entry.outcome === "not-joined",
    )) {
      const rows = identityRows(fixture);
      const { groups, probable } = resolveCompanies(rows);

      expect(groups, fixture.case).toHaveLength(rows.length);
      expect(probable, fixture.case).toEqual([]);
    }
  });

  it("reports a probable pair with its reason, and does not join it", () => {
    for (const fixture of cases.filter(
      (entry) => entry.outcome === "probable",
    )) {
      const rows = identityRows(fixture);
      const { groups, probable } = resolveCompanies(rows);

      expect(groups, fixture.case).toHaveLength(rows.length);
      expect(probable, fixture.case).toEqual([
        {
          reason: fixture.reason,
          ids: [...rows.map((entry) => entry.id)].sort(),
        },
      ]);
    }
  });

  it("reads a Source's own directory page as no host at all", () => {
    const doordash = cases.find((entry) => entry.case === "doordash")!;
    const pear = identityRows(doordash).find((entry) =>
      entry.id.endsWith("c"),
    )!;

    // The row really does carry a website; it is `pear.vc`, which says nothing about which
    // company this is, so the rules fall through to the name.
    expect(pear.websiteHost).toBe("pear.vc");
    expect(identifyingHost(pear.websiteHost)).toBeNull();
  });

  /**
   * The property the report, the assignment and these tests all rest on: the answer is about the
   * rows and not about the order they were read in. Twenty shuffles of every fixture row at
   * once, which is also the only test that lets the cases meet each other.
   */
  it("gives the same answer whatever order the rows arrive in", () => {
    const rows = cases.flatMap(identityRows);
    const expected = JSON.stringify(resolveCompanies(rows));

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const shuffled = [...rows];

      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }

      expect(JSON.stringify(resolveCompanies(shuffled))).toBe(expected);
    }
  });

  it("holds every fixture row in exactly one group", () => {
    const rows = cases.flatMap(identityRows);
    const { groups } = resolveCompanies(rows);

    expect(groups.flat().sort()).toEqual(rows.map((entry) => entry.id).sort());
  });
});

describe("two namesakes with at most one host", () => {
  it("joins them when they state the same city", () => {
    const { groups, joins, probable } = resolveCompanies([
      row("a", { name: "Sprocket", location: "Oakland, CA" }),
      row("b", {
        name: "sprocket",
        websiteHost: "sprocket.com",
        location: "Oakland, California",
      }),
    ]);

    expect(groups).toEqual([["a", "b"]]);
    expect(joinRuleOfGroup(groups[0]!, joins)).toBe("name+city");
    expect(probable).toEqual([]);
  });

  it("joins them when they share a Founder", () => {
    const { groups, joins } = resolveCompanies([
      row("a", {
        name: "Sprocket",
        location: "Oakland, CA",
        founderNames: ["Ada Lovelace"],
      }),
      row("b", {
        name: "Sprocket",
        location: "Austin, TX",
        founderNames: ["  ada   lovelace "],
      }),
    ]);

    expect(groups).toEqual([["a", "b"]]);
    expect(joinRuleOfGroup(groups[0]!, joins)).toBe("name+founder");
  });

  it("joins them when either states no place", () => {
    const { groups, joins } = resolveCompanies([
      row("a", { name: "Sprocket", location: "Oakland, CA" }),
      row("b", { name: "Sprocket", location: null }),
    ]);

    expect(groups).toEqual([["a", "b"]]);
    expect(joinRuleOfGroup(groups[0]!, joins)).toBe("name-only");
  });

  it("refuses to join two stated cities that differ", () => {
    const { groups, probable } = resolveCompanies([
      row("a", { name: "Sprocket", location: "Oakland, CA" }),
      row("b", { name: "Sprocket", location: "Austin, TX" }),
    ]);

    expect(groups).toEqual([["a"], ["b"]]);
    expect(probable).toEqual([
      { reason: "same-name-different-city", ids: ["a", "b"] },
    ]);
  });

  it("never joins two different hosts, whatever else agrees", () => {
    const { groups, probable } = resolveCompanies([
      row("a", {
        name: "Sprocket",
        websiteHost: "sprocket.health",
        location: "Oakland, CA",
        founderNames: ["Ada Lovelace"],
      }),
      row("b", {
        name: "Sprocket",
        websiteHost: "sprocketcloud.com",
        location: "Oakland, CA",
        founderNames: ["Ada Lovelace"],
      }),
    ]);

    expect(groups).toEqual([["a"], ["b"]]);
    expect(probable).toEqual([]);
  });

  /**
   * The Ticket's headline guarantee is about groups and not about pairs: "Camber" is two
   * companies, and a third Source listing a "Camber" without a website must not be the bridge
   * that makes them one. Every pair below passes the rules on its own, which is exactly why the
   * rules are held to the group.
   */
  it("never lets a row stating no website join two hosts through itself", () => {
    const { groups, joins, probable } = resolveCompanies([
      row("a", {
        name: "Camber",
        websiteHost: "camber.health",
        location: "New York, NY",
      }),
      row("b", { name: "Camber", websiteHost: "cambercloud.com" }),
      row("c", { name: "Camber" }),
    ]);

    expect(groups).toEqual([["a"], ["b"], ["c"]]);
    expect(joins).toEqual([]);
    expect(probable).toEqual([
      { reason: "same-name-ambiguous-host", ids: ["a", "c"] },
      { reason: "same-name-ambiguous-host", ids: ["b", "c"] },
    ]);
  });

  it("still joins two namesakes that both state no website", () => {
    const { groups, joins } = resolveCompanies([
      row("a", { name: "Camber", websiteHost: "camber.health" }),
      row("b", { name: "Camber", websiteHost: "cambercloud.com" }),
      row("c", { name: "Camber" }),
      row("d", { name: "Camber" }),
    ]);

    expect(groups).toEqual([["a"], ["b"], ["c", "d"]]);
    expect(joins).toEqual([{ rule: "name-only", ids: ["c", "d"] }]);
  });

  /**
   * The same guarantee one step further out: no pair here states two hosts, and no row is a
   * namesake of both, yet joining all three pairs would carry `sprocket.health` and
   * `sprocketcloud.com` into one company. The chain is refused where it closes.
   */
  it("refuses a chain of name joins that would carry one group's host into another", () => {
    const { groups, probable } = resolveCompanies([
      row("a", {
        name: "Sprocket",
        websiteHost: "sprocket.health",
        location: "Oakland, CA",
      }),
      row("b", {
        name: "Sprocket",
        websiteHost: "sprocketcloud.com",
        location: "Austin, TX",
      }),
      row("c", {
        name: "Sprocket",
        location: "Oakland, CA",
        founderNames: ["Ada Lovelace"],
      }),
      row("d", {
        name: "Sprocket",
        location: "Austin, TX",
        founderNames: ["Ada Lovelace"],
      }),
    ]);

    expect(groups).toEqual([
      ["a", "c"],
      ["b", "d"],
    ]);
    expect(probable).toEqual([
      { reason: "same-name-different-city", ids: ["a", "d"] },
      { reason: "same-name-different-city", ids: ["b", "c"] },
      { reason: "same-name-ambiguous-host", ids: ["c", "d"] },
    ]);
  });

  it("decides the ambiguous cases the same way whatever order they arrive in", () => {
    const rows = [
      row("a", {
        name: "Camber",
        websiteHost: "camber.health",
        location: "New York, NY",
      }),
      row("b", { name: "Camber", websiteHost: "cambercloud.com" }),
      row("c", { name: "Camber", location: "New York, NY" }),
      row("d", { name: "Camber" }),
    ];
    const expected = JSON.stringify(resolveCompanies(rows));

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const shuffled = [...rows];

      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }

      expect(JSON.stringify(resolveCompanies(shuffled))).toBe(expected);
    }
  });

  it("counts a row nothing joined as a company of one", () => {
    expect(resolveCompanies([row("a", { name: "Sprocket" })]).groups).toEqual([
      ["a"],
    ]);
    expect(resolveCompanies([]).groups).toEqual([]);
  });
});
