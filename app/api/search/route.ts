import { getDb } from "../../../db/connection";
import { asUser } from "../../../db/rls";
import {
  searchProfiles,
  searchQuerySchema,
  type SearchProfile,
} from "../../../db/search";
import { authenticated } from "../../../lib/api/authenticated";
import { unprocessable } from "../../../lib/api/responses";
import { wireText, wireTextNullable } from "../../../lib/api/wire-text";

/**
 * `name`, `description` and `location` are run through `wireText` per Ticket #481: ingest
 * already sanitises all three, but this is the guard for a row an ingest run or the backfill
 * has not reached yet.
 */
function toJson(profile: SearchProfile) {
  return {
    id: profile.id,
    name: wireText(profile.name),
    description: wireText(profile.description),
    sector: profile.sector,
    stage: profile.stage,
    location: wireTextNullable(profile.location),
    created_at: profile.createdAt.toISOString(),
    decision: profile.decision,
  };
}

/**
 * The Search tab's own route, per the Ticket: not another `filter=` on `GET /api/profiles`,
 * which is the Deck and the Watchlist. Reads and writes nothing `asUser()` does not already
 * guard, and runs no query at all when both `sector` and `stage` are empty — the Ticket's "do
 * not load the Catalogue" is enforced here, before `getDb()` is ever called, rather than left to
 * the client's own choice not to ask.
 */
export const GET = authenticated(async (request, user) => {
  const searchParams = request.nextUrl.searchParams;
  const query = searchQuerySchema.safeParse({
    sector: searchParams.getAll("sector"),
    stage: searchParams.getAll("stage"),
    limit: searchParams.get("limit") ?? undefined,
    cursor: searchParams.get("cursor") ?? undefined,
  });

  if (!query.success) {
    return unprocessable(query.error);
  }

  const { sector, stage, limit, cursor } = query.data;

  if (sector.length === 0 && stage.length === 0) {
    return Response.json({ profiles: [], next_cursor: null });
  }

  const page = await asUser(getDb(), user.id, (tx) =>
    searchProfiles(tx, {
      userId: user.id,
      sectors: sector,
      stages: stage,
      limit,
      cursor,
    }),
  );

  return Response.json({
    profiles: page.profiles.map(toJson),
    next_cursor: page.nextCursor,
  });
});
