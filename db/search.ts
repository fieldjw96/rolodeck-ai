import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { notArchived } from "./archived";
import type { Database } from "./connection";
import { companyPartition, siblingFilledColumns } from "./deck";
import {
  EMPTY_HIRING_SUMMARY,
  readHiringSummary,
  type HiringSummary,
} from "./open-roles";
import {
  SECTOR_VALUES,
  STAGE_VALUES,
  type CompanyLinks,
  type Founder,
} from "./profile-input";
import { profiles, swipes, type SwipeDecision } from "./schema";

/**
 * The Search tab's own page size, next to `DEFAULT_PAGE_SIZE`/`MAX_PAGE_SIZE` in `db/deck.ts`:
 * a separate pair rather than a shared one, because the Ticket gives Search its own query and
 * route and nothing says the two ever have to agree. See #436.
 */
export const SEARCH_DEFAULT_PAGE_SIZE = 20;
export const SEARCH_MAX_PAGE_SIZE = 50;

/**
 * Where a page of Search results resumes: the newest-first order's own columns, with the id as
 * the final tiebreak — the same shape `DeckCursor` is for the Deck, minus the score Search never
 * computes. Opaque to the client for the same reason: `decodeSearchCursor` treats whatever comes
 * back as hostile.
 */
export type SearchCursor = { createdAt: Date; id: string };

const CURSOR_SEPARATOR = " ";

export function encodeSearchCursor(cursor: SearchCursor): string {
  return Buffer.from(
    [cursor.createdAt.toISOString(), cursor.id].join(CURSOR_SEPARATOR),
    "utf8",
  ).toString("base64url");
}

const searchCursorPartsSchema = z.tuple([z.iso.datetime(), z.guid()]);

/** The cursor a request sent back, or null if it is not one this endpoint could have issued. */
export function decodeSearchCursor(raw: string): SearchCursor | null {
  const parts = searchCursorPartsSchema.safeParse(
    Buffer.from(raw, "base64url").toString("utf8").split(CURSOR_SEPARATOR),
  );

  if (!parts.success) {
    return null;
  }

  return { createdAt: new Date(parts.data[0]), id: parts.data[1] };
}

/**
 * One multi-select query param, validated against a controlled vocabulary and naming the field
 * on failure the way `/api/profiles` names `filter` — not `sector.0`, which is what a bare
 * `z.array(z.enum(...))` would report for the same bad value, per issueField in
 * `lib/zod/issues.ts`.
 */
function slugArraySchema<T extends string>(
  values: readonly T[],
  field: string,
) {
  return z
    .array(z.string())
    .default([])
    .transform((raw: string[], ctx) => {
      const invalid = raw.find(
        (value) => !(values as readonly string[]).includes(value),
      );

      if (invalid !== undefined) {
        // No `path` here: this schema already sits at `sector`/`stage` inside the outer
        // object, so adding the field's own name again would report `sector.sector`.
        ctx.addIssue({
          code: "custom",
          message: `must be one of the controlled ${field} values, not ${JSON.stringify(invalid)}`,
        });
        return z.NEVER;
      }

      return raw as T[];
    });
}

/**
 * `GET /api/search`'s own query params. `sector` and `stage` are each the full set of slugs a
 * Company Profile can carry — `STAGE_VALUES` here, not the Deck preference's
 * `STATED_STAGE_VALUES`, since Search is a direct filter rather than a rank and `not-stated` is
 * as searchable a Stage as any other. An empty array constrains neither, per the Ticket: that is
 * `searchProfiles`' job to read, not this schema's to reject.
 */
export const searchQuerySchema = z.object({
  sector: slugArraySchema(SECTOR_VALUES, "sector"),
  stage: slugArraySchema(STAGE_VALUES, "stage"),
  limit: z.coerce
    .number({ error: "must be a number" })
    .int("must be a whole number of Profiles")
    .min(1, "must be at least 1")
    .max(SEARCH_MAX_PAGE_SIZE, `must not be more than ${SEARCH_MAX_PAGE_SIZE}`)
    .default(SEARCH_DEFAULT_PAGE_SIZE),
  cursor: z
    .string()
    .transform((raw, ctx) => {
      const cursor = decodeSearchCursor(raw);

      if (cursor === null) {
        ctx.addIssue({
          code: "custom",
          message: "is not a cursor this endpoint issued",
        });
        return z.NEVER;
      }

      return cursor;
    })
    .optional(),
});

export type SearchProfile = {
  id: string;
  name: string;
  /** The Source's own company description — the pitch the row's Source wrote, `notNull` in
   * `db/schema.ts`. This row's own, never a Sibling's, for the same reason `sector`, `stage` and
   * `location` are: Search is a direct filter and fills none of its own row's fields. The opened
   * card's own `website`, `founders`, `links` and `sources` below are a different thing: those
   * follow the Deck's Sibling fill rule, read for the page's rows alone once they are cut to
   * `limit`, the same bound `readDeckPage` keeps. See `siblingFilledColumns` in `db/deck.ts`. */
  description: string;
  sector: string;
  stage: string;
  location: string | null;
  createdAt: Date;
  /** This reader's current Keep or Pass on the company this row stands for — across every
   * Sibling, not just this row — or null where they have decided nothing. See `readDecisions`. */
  decision: SwipeDecision | null;
  /** The row's own value, or the newest Sibling's — `siblingFilledColumns` in `db/deck.ts`,
   * read for this page's rows only. */
  website: string | null;
  founders: Founder[] | null;
  links: CompanyLinks | null;
  /** Every Source that found the company, sorted. See `siblingSources` in `db/deck.ts`. */
  sources: string[];
  /** This company's open-role counts, from `readHiringSummary`, read for the page's rows only. */
  hiring: HiringSummary;
};

export type SearchPage = {
  profiles: SearchProfile[];
  /** Null on the last page, which is how a caller knows there is nothing more to load. */
  nextCursor: string | null;
};

/**
 * This reader's newest decision for each of `companyKeys`, read by the same `companyPartition`
 * every company-key comparison in `db/deck.ts` reads. One flat query, bounded by the page
 * `searchProfiles` already cut to `limit` — never a correlated subquery run once per row of the
 * Catalogue, which is the regression #433 and `db/deck-scale.test.ts` exist to keep out. A
 * company can have more than one Sibling swiped (rare, and never by the same reader on the same
 * row twice), so the newest by `(decided_at, id)` is picked in JavaScript once the bounded result
 * is back, the same tiebreak `isNewestDecisionForCompany` uses in SQL.
 */
async function readDecisions(
  db: Database,
  userId: string,
  companyKeys: readonly string[],
): Promise<Map<string, SwipeDecision>> {
  if (companyKeys.length === 0) {
    return new Map();
  }

  const rows = await db
    .select({
      companyKey: companyPartition.as("company_key"),
      profileId: profiles.id,
      decision: swipes.decision,
      decidedAt: swipes.decidedAt,
    })
    .from(profiles)
    .innerJoin(
      swipes,
      and(eq(swipes.profileId, profiles.id), eq(swipes.userId, userId)),
    )
    .where(inArray(companyPartition, companyKeys));

  const newest = new Map<
    string,
    { decision: SwipeDecision; decidedAt: Date; profileId: string }
  >();

  for (const row of rows) {
    const current = newest.get(row.companyKey);
    const isNewer =
      current === undefined ||
      row.decidedAt.getTime() > current.decidedAt.getTime() ||
      (row.decidedAt.getTime() === current.decidedAt.getTime() &&
        row.profileId > current.profileId);

    if (isNewer) {
      newest.set(row.companyKey, row);
    }
  }

  return new Map(
    [...newest.entries()].map(([key, row]) => [key, row.decision]),
  );
}

/**
 * The statement that decides which Company Profiles a page is cut from, and in what order: the
 * Sector/Stage filter, not Archived, windowed down to one row per company, ordered newest
 * `created_at` first with `id` as the tiebreak — the same pair `SearchCursor` carries — and
 * wrapped in the `limit + 1` the cursor pages over. Its own function, and exported, so
 * `db/search-scale.test.ts` can `EXPLAIN` the statement `searchProfiles` actually runs rather
 * than a hand-copied lookalike of it — the same reason `dealtQuery` is exported from
 * `db/deck.ts`.
 *
 * Deliberately not the Deck's query: no `deckScore`, no `DECK_RANK_WEIGHTS`, no area filter, no
 * `undecidedBy`, and no Sibling field fill — `description`, `sector`, `stage` and `location` are
 * each the row's own value, never a Sibling's. The one thing shared with `db/deck.ts` is `companyPartition`,
 * read here as a plain `partition by` target over the already-filtered rows rather than inside
 * a correlated subquery, so a seq scan under it never runs once per row of the Catalogue.
 */
export function searchQuery(
  db: Database,
  {
    sectors,
    stages,
    limit,
    cursor,
  }: {
    sectors: readonly string[];
    stages: readonly string[];
    limit: number;
    cursor?: SearchCursor;
  },
) {
  const matched = db
    .select({
      id: profiles.id,
      name: profiles.name,
      description: profiles.description,
      sector: profiles.sector,
      stage: profiles.stage,
      location: profiles.location,
      createdAt: profiles.createdAt,
      companyKey: companyPartition.as("company_key"),
      // 1 for the newest row standing for this company among the rows that matched the filter,
      // counting up through its other matching Siblings. A Sibling that did not match the
      // filter is not in this set at all, so a company reaches the page under whichever of its
      // Siblings matched, never hidden because a different Sibling's row happened to be newer.
      companyRank:
        sql<number>`row_number() over (partition by ${companyPartition} order by ${profiles.createdAt} desc, ${profiles.id} desc)`.as(
          "company_rank",
        ),
    })
    .from(profiles)
    .where(
      and(
        notArchived,
        sectors.length === 0 ? undefined : inArray(profiles.sector, sectors),
        stages.length === 0 ? undefined : inArray(profiles.stage, stages),
      ),
    )
    .as("matched");

  return db
    .select({
      id: matched.id,
      name: matched.name,
      description: matched.description,
      sector: matched.sector,
      stage: matched.stage,
      location: matched.location,
      createdAt: matched.createdAt,
      companyKey: matched.companyKey,
    })
    .from(matched)
    .where(
      and(
        sql`${matched.companyRank} = 1`,
        cursor === undefined
          ? undefined
          : sql`(${matched.createdAt}, ${matched.id}) < (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::uuid)`,
      ),
    )
    .orderBy(desc(matched.createdAt), desc(matched.id))
    .limit(limit + 1);
}

/**
 * The opened card's own fields for `ids` alone — `siblingFilledColumns` (`db/deck.ts`)'s
 * Sibling fill for `website`, `founders`, `links` and `sources` — keyed by Profile id. Run only
 * once `searchProfiles` has already cut its page to `limit`, the same bound `readDeckPage` keeps
 * for `deckColumns`: a correlated subquery per field runs once per row selected here, so calling
 * this for the whole Catalogue rather than for a cut page is exactly the regression
 * `db/search-scale.test.ts` and #433 exist to keep out of `searchQuery` itself.
 */
async function readSiblingFilledFields(
  db: Database,
  ids: readonly string[],
): Promise<
  Map<
    string,
    Pick<SearchProfile, "website" | "founders" | "links" | "sources">
  >
> {
  if (ids.length === 0) {
    return new Map();
  }

  const rows = await db
    .select({ id: profiles.id, ...siblingFilledColumns(db) })
    .from(profiles)
    .where(inArray(profiles.id, ids));

  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * One page of Search: every Company Profile matching the given Sectors and Stages (OR within a
 * list, AND between the two, neither constraining anything when it is empty), not Archived, one
 * row per company. Already Kept or Passed companies are included, with `decision` naming which.
 *
 * The opened card's own `website`, `founders`, `links`, `sources` and `hiring` are read here too,
 * for the page's rows alone, after `rows` is already cut to `limit`: see
 * `readSiblingFilledFields` and `readHiringSummary`. `searchQuery` itself stays the flat,
 * subquery-free statement `db/search-scale.test.ts` holds it to; the fill is a second, separate
 * query bounded by the page's own ids, the same way `readDeckPage` bounds `deckColumns`.
 */
export async function searchProfiles(
  db: Database,
  {
    userId,
    sectors,
    stages,
    limit,
    cursor,
  }: {
    userId: string;
    sectors: readonly string[];
    stages: readonly string[];
    limit: number;
    cursor?: SearchCursor;
  },
): Promise<SearchPage> {
  const rows = await searchQuery(db, { sectors, stages, limit, cursor });
  const page = rows.slice(0, limit);
  const last = page.at(-1);

  const ids = page.map((row) => row.id);

  const [decisions, filledFields, hiring] = await Promise.all([
    readDecisions(
      db,
      userId,
      page.map((row) => row.companyKey),
    ),
    readSiblingFilledFields(db, ids),
    readHiringSummary(db, ids),
  ]);

  return {
    profiles: page.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      sector: row.sector,
      stage: row.stage,
      location: row.location,
      createdAt: row.createdAt,
      decision: decisions.get(row.companyKey) ?? null,
      website: filledFields.get(row.id)?.website ?? null,
      founders: filledFields.get(row.id)?.founders ?? null,
      links: filledFields.get(row.id)?.links ?? null,
      sources: filledFields.get(row.id)?.sources ?? [],
      hiring: hiring.get(row.id) ?? EMPTY_HIRING_SUMMARY,
    })),
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeSearchCursor({ createdAt: last.createdAt, id: last.id })
        : null,
  };
}
