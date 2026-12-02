// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { assignCompanyIds } from "./company-identity";
import {
  readHasJobBoard,
  readHiringSummary,
  readOpenRoles,
  type OpenRole,
} from "./open-roles";
import type { ProfileProvenance } from "./provenance";
import { jobBoards, jobPostings, profiles } from "./schema";
import { createScratchDb, type ScratchDb } from "./testing/scratch-db";
import { seedSiblings } from "./testing/seed-profiles";

/**
 * `readOpenRoles`, `readHasJobBoard` and `readHiringSummary`: the read side of Open roles, run
 * against real Postgres so the Siblings join (`sameCompany`/`companyPartition`, `db/deck.ts`)
 * is exercised rather than described. See docs/adr/0029.
 */

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 30, 12);

const PROVENANCE: ProfileProvenance = {
  name: "scraped",
  description: "scraped",
  sector: "scraped",
  stage: "enriched",
  website: "scraped",
  location: null,
  founders: null,
  links: null,
};

let scratch: ScratchDb;

/** A standalone Company Profile — a company of one, so it never collapses with another by
 * `assignCompanyIds`. Arranged as the superuser, which bypasses RLS: a test's fixtures are
 * not under test. */
async function profile(name: string): Promise<string> {
  const [row] = await scratch.db
    .insert(profiles)
    .values({
      source: "ycombinator",
      name,
      description: `${name}, for the Open roles tests.`,
      sector: "developer-tools",
      stage: "seed",
      website: `https://${name.toLowerCase()}.example`,
      provenance: PROVENANCE,
    })
    .returning({ id: profiles.id });

  await assignCompanyIds(scratch.db);

  return row!.id;
}

const posting = (
  profileId: string,
  title: string,
  overrides: Partial<{
    location: string | null;
    employmentType: "full-time" | "part-time" | "internship";
    isInternship: boolean;
    isBayArea: boolean;
    postedAt: Date | null;
    closedAt: Date | null;
    provider: "lever" | "ashby" | "greenhouse";
    externalId: string;
  }> = {},
) => ({
  profileId,
  provider: overrides.provider ?? "lever",
  externalId: overrides.externalId ?? title.toLowerCase().replace(/\s+/g, "-"),
  title,
  location: overrides.location ?? "San Francisco, CA",
  employmentType: overrides.employmentType ?? "full-time",
  isInternship: overrides.isInternship ?? false,
  isBayArea: overrides.isBayArea ?? true,
  url: `https://jobs.lever.co/acme/${title.toLowerCase().replace(/\s+/g, "-")}`,
  postedAt: overrides.postedAt ?? null,
  closedAt: overrides.closedAt ?? null,
});

async function addPostings(...rows: ReturnType<typeof posting>[]) {
  await scratch.db.insert(jobPostings).values(rows);
}

async function addBoard(profileId: string) {
  await scratch.db.insert(jobBoards).values({
    profileId,
    provider: "lever",
    board: "acme",
    boardUrl: "https://acme.example/careers",
    checkedAt: new Date(NOW),
    status: "ok",
  });
}

beforeAll(async () => {
  scratch = await createScratchDb();
}, 60_000);

afterAll(async () => {
  await scratch?.close();
});

beforeEach(async () => {
  await scratch.reset();
  await scratch.db.delete(jobPostings);
  await scratch.db.delete(jobBoards);
  await scratch.db.delete(profiles);
});

describe("readOpenRoles", () => {
  it("lists a Company Profile's open postings, newest posted_at first, nulls last", async () => {
    const acme = await profile("Acme");
    await addPostings(
      posting(acme, "Backend Engineer", {
        postedAt: new Date(NOW - 2 * DAY),
      }),
      posting(acme, "No Date Stated", { postedAt: null }),
      posting(acme, "Frontend Engineer", { postedAt: new Date(NOW - DAY) }),
    );

    const roles = await readOpenRoles(scratch.db, acme);

    expect(roles.map((role) => role.title)).toEqual([
      "Frontend Engineer",
      "Backend Engineer",
      "No Date Stated",
    ]);
  });

  it("excludes closed postings", async () => {
    const acme = await profile("Acme");
    await addPostings(
      posting(acme, "Open Role"),
      posting(acme, "Closed Role", { closedAt: new Date(NOW) }),
    );

    const roles = await readOpenRoles(scratch.db, acme);

    expect(roles.map((role) => role.title)).toEqual(["Open Role"]);
  });

  it("includes a Sibling's open postings, including one whose profile_id is the Sibling's", async () => {
    const [yc, showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: ["ycombinator", "show-hn"],
    });

    // Checked most recently under the `show-hn` row — docs/adr/0029's "profile_id moves"
    // case: the posting sits on the Sibling, not on the id the Roles tab was asked about.
    await addPostings(posting(showHn!, "Platform Engineer"));

    const roles = await readOpenRoles(scratch.db, yc!);

    expect(roles.map((role) => role.title)).toEqual(["Platform Engineer"]);
  });

  it("answers [] for a Company Profile with no open postings", async () => {
    const acme = await profile("Acme");

    expect(await readOpenRoles(scratch.db, acme)).toEqual([]);
  });

  it("answers [] for an id that is not a Company Profile", async () => {
    expect(
      await readOpenRoles(scratch.db, "00000000-0000-0000-0000-000000000000"),
    ).toEqual([]);
  });

  /**
   * Archived, on both rows this reads. Hiding a company from the app has to hide its Roles tab
   * too, or the one surface that never applied the marker answers with live data about a company
   * every other read path has stopped naming. See docs/adr/0031.
   */
  it("answers [] for an Archived Company Profile that has open postings", async () => {
    const [showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [{ source: "show-hn", archived: "retired-source" }],
    });
    await addPostings(posting(showHn!, "Platform Engineer"));

    expect(await readOpenRoles(scratch.db, showHn!)).toEqual([]);
  });

  it("leaves out a posting owned by an Archived Sibling, and keeps the live Sibling's own", async () => {
    const [yc, showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [
        "ycombinator",
        { source: "show-hn", archived: "retired-source" },
      ],
    });
    await addPostings(
      posting(yc!, "Backend Engineer"),
      posting(showHn!, "Platform Engineer", { externalId: "platform-eng" }),
    );

    // The live Sibling still answers — archiving the retired row costs the company its record
    // nowhere — but it answers with its own roles and not the Archived row's.
    expect(
      (await readOpenRoles(scratch.db, yc!)).map((role) => role.title),
    ).toEqual(["Backend Engineer"]);
  });

  it("hands back each field a role card reads", async () => {
    const acme = await profile("Acme");
    const postedAt = new Date(NOW - DAY);
    await addPostings(
      posting(acme, "Summer Intern", {
        location: "Remote",
        employmentType: "internship",
        isInternship: true,
        postedAt,
      }),
    );

    const [role] = await readOpenRoles(scratch.db, acme);

    expect(role).toEqual<OpenRole>({
      title: "Summer Intern",
      location: "Remote",
      employmentType: "internship",
      isInternship: true,
      url: "https://jobs.lever.co/acme/summer-intern",
      postedAt,
    });
  });
});

describe("readHasJobBoard", () => {
  it("is true when the Company Profile has a job_boards row", async () => {
    const acme = await profile("Acme");
    await addBoard(acme);

    expect(await readHasJobBoard(scratch.db, acme)).toBe(true);
  });

  it("is true when a Sibling has the job_boards row", async () => {
    const [yc, showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: ["ycombinator", "show-hn"],
    });
    await addBoard(showHn!);

    expect(await readHasJobBoard(scratch.db, yc!)).toBe(true);
  });

  it("is false when neither the Company Profile nor any Sibling has one", async () => {
    const acme = await profile("Acme");

    expect(await readHasJobBoard(scratch.db, acme)).toBe(false);
  });

  it("is false for an Archived Company Profile that has a board", async () => {
    const [showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [{ source: "show-hn", archived: "retired-source" }],
    });
    await addBoard(showHn!);

    expect(await readHasJobBoard(scratch.db, showHn!)).toBe(false);
  });

  /** Agreeing with `readOpenRoles` above, which hides that Sibling's postings: `true` here with
   * nothing listed there is the tab saying "this board lists nothing open" about roles that were
   * hidden rather than absent. */
  it("is false when only an Archived Sibling has the board", async () => {
    const [yc, showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [
        "ycombinator",
        { source: "show-hn", archived: "retired-source" },
      ],
    });
    await addBoard(showHn!);

    expect(await readHasJobBoard(scratch.db, yc!)).toBe(false);
  });
});

describe("readHiringSummary", () => {
  it("counts open postings, internships and Bay Area postings per company, in one query", async () => {
    const acme = await profile("Acme");
    const globex = await profile("Globex");
    await addPostings(
      posting(acme, "Engineer"),
      posting(acme, "Intern", { isInternship: true, isBayArea: false }),
      posting(acme, "Closed Role", { closedAt: new Date(NOW) }),
      posting(globex, "Sales Lead", { isBayArea: true }),
    );

    const summary = await readHiringSummary(scratch.db, [acme, globex]);

    expect(summary.get(acme)).toEqual({
      open: 2,
      internships: 1,
      bayArea: 1,
    });
    expect(summary.get(globex)).toEqual({
      open: 1,
      internships: 0,
      bayArea: 1,
    });
  });

  it("counts a Sibling's postings under every Sibling's own id", async () => {
    const [yc, showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: ["ycombinator", "show-hn"],
    });
    await addPostings(posting(showHn!, "Platform Engineer"));

    const summary = await readHiringSummary(scratch.db, [yc!, showHn!]);

    expect(summary.get(yc!)).toEqual({ open: 1, internships: 0, bayArea: 1 });
    expect(summary.get(showHn!)).toEqual({
      open: 1,
      internships: 0,
      bayArea: 1,
    });
  });

  it("gives every requested id a zero entry when it has no open postings", async () => {
    const acme = await profile("Acme");

    expect(await readHiringSummary(scratch.db, [acme])).toEqual(
      new Map([[acme, { open: 0, internships: 0, bayArea: 0 }]]),
    );
  });

  it("answers an empty Map for no ids, without a query", async () => {
    expect(await readHiringSummary(scratch.db, [])).toEqual(new Map());
  });

  /** The badge counts what the tab lists: an Archived Sibling's postings are hidden from
   * `readOpenRoles`, so counting them here would badge "Hiring" over an empty tab. The left
   * join still gives the live row its entry, at zero. See docs/adr/0031. */
  it("does not count an Archived Sibling's postings under the live Sibling", async () => {
    const [yc, showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [
        "ycombinator",
        { source: "show-hn", archived: "retired-source" },
      ],
    });
    await addPostings(posting(showHn!, "Platform Engineer"));

    expect(await readHiringSummary(scratch.db, [yc!])).toEqual(
      new Map([[yc!, { open: 0, internships: 0, bayArea: 0 }]]),
    );
  });

  /** The other half of the same rule: an Archived row handed in as a *requested* id. Neither
   * caller does that — both apply the marker first — but answering with the live Sibling's count
   * would be a hidden company's badge, so this refuses the id instead and `EMPTY_HIRING_SUMMARY`
   * is what `withHiring` (`db/deck.ts`) reads the missing entry as. See docs/adr/0031. */
  it("gives an Archived Company Profile no entry, not its live Sibling's count", async () => {
    const [yc, showHn] = await seedSiblings(scratch.db, {
      name: "Sprocket",
      sources: [
        "ycombinator",
        { source: "show-hn", archived: "retired-source" },
      ],
    });
    await addPostings(posting(yc!, "Backend Engineer"));

    const summary = await readHiringSummary(scratch.db, [yc!, showHn!]);

    expect(summary.get(yc!)).toEqual({ open: 1, internships: 0, bayArea: 1 });
    expect(summary.has(showHn!)).toBe(false);
  });
});
