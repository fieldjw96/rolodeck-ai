import { getDb } from "../../../db/connection";
import {
  filterQuerySchema,
  pagingQuerySchema,
  readDeckPage,
  readKeptProfiles,
  type DeckProfile,
} from "../../../db/deck";
import type { Founder } from "../../../db/profile-input";
import { asUser } from "../../../db/rls";
import { authenticated } from "../../../lib/api/authenticated";
import { unprocessable } from "../../../lib/api/responses";
import { wireText, wireTextNullable } from "../../../lib/api/wire-text";

/** A founder on the wire, `name`/`role`/`bio` run through `wireText` for the reason `toJson`
 * below gives. */
function founderToJson(founder: Founder) {
  return {
    ...founder,
    name: wireText(founder.name),
    role: founder.role === undefined ? undefined : wireText(founder.role),
    bio: founder.bio === undefined ? undefined : wireText(founder.bio),
  };
}

/**
 * A Profile on the wire. Keys are the column names, which is also where `next_cursor` gets
 * its shape; `sources` is the one key that is not a column, because a company's Sources are a
 * fact about its Siblings rather than about the row. The Deck sends no owner because a Company Profile has none: it is Catalogue, the
 * same row for every User. See docs/adr/0019.
 *
 * `name`, `description`, `location` and each founder's `name`/`role`/`bio` are run through
 * `wireText` per Ticket #481: ingest already sanitises every one of them, but this is the guard
 * for a row an ingest run or the backfill has not reached yet.
 */
function toJson(profile: DeckProfile) {
  return {
    id: profile.id,
    name: wireText(profile.name),
    description: wireText(profile.description),
    sector: profile.sector,
    stage: profile.stage,
    website: profile.website,
    location: wireTextNullable(profile.location),
    founders: profile.founders?.map(founderToJson) ?? null,
    links: profile.links,
    // Every Source that found the company, not the one Source whose row won the Deck's order:
    // `source` is still left out for the reason the comment above gives. See docs/adr/0028.
    sources: profile.sources,
    provenance: profile.provenance,
    created_at: profile.createdAt.toISOString(),
    // This company's open-role counts, from `readHiringSummary`, which is what the Deck's and
    // the Watchlist's "Hiring" badge and the Watchlist's two filters read. See docs/adr/0029.
    hiring: {
      open: profile.hiring.open,
      internships: profile.hiring.internships,
      bay_area: profile.hiring.bayArea,
    },
  };
}

/**
 * One page of the Deck. This is the only way Profiles reach a browser, per CLAUDE.md: the
 * query runs on the server, inside a transaction that presents itself to Postgres as the
 * signed-in user, so the RLS policy is underneath the answer as well as the `where` clause.
 */
export const GET = authenticated(async (request, user) => {
  const searchParams = request.nextUrl.searchParams;
  const filter = filterQuerySchema.safeParse({
    filter: searchParams.get("filter") ?? undefined,
  });

  if (!filter.success) {
    return unprocessable(filter.error);
  }

  // The Watchlist: every Kept Profile, unpaged. See `readKeptProfiles`. `limit`/`cursor` are
  // never parsed here, so a Watchlist caller sending either is not 422'd for paging it does
  // not use.
  if (filter.data.filter === "kept") {
    const kept = await asUser(getDb(), user.id, (tx) =>
      readKeptProfiles(tx, user.id),
    );

    return Response.json({ profiles: kept.map(toJson), next_cursor: null });
  }

  const paging = pagingQuerySchema.safeParse({
    limit: searchParams.get("limit") ?? undefined,
    cursor: searchParams.get("cursor") ?? undefined,
  });

  if (!paging.success) {
    return unprocessable(paging.error);
  }

  const page = await asUser(getDb(), user.id, (tx) =>
    readDeckPage(tx, {
      userId: user.id,
      limit: paging.data.limit,
      cursor: paging.data.cursor,
    }),
  );

  return Response.json({
    profiles: page.profiles.map(toJson),
    next_cursor: page.nextCursor,
  });
});
