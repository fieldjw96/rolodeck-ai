import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { notArchived } from "../../../../../db/archived";
import { getDb } from "../../../../../db/connection";
import {
  readHasJobBoard,
  readOpenRoles,
  type OpenRole,
} from "../../../../../db/open-roles";
import { EMPLOYMENT_TYPES } from "../../../../../db/opening-input";
import { asUser } from "../../../../../db/rls";
import { profiles } from "../../../../../db/schema";
import { authenticated } from "../../../../../lib/api/authenticated";
import { notFound, unprocessable } from "../../../../../lib/api/responses";
import { wireText, wireTextNullable } from "../../../../../lib/api/wire-text";

/** The dynamic segment is external input like anything else. See `../../swipe.ts`. */
const paramsSchema = z.object({ id: z.guid("must be a Profile id") });

type RolesContext = { params: Promise<{ id: string }> };

/** A posting on the wire. Keys are the column names, matching `GET /api/profiles`'s own style. */
const roleWireSchema = z.object({
  title: z.string(),
  location: z.string().nullable(),
  employment_type: z.enum(EMPLOYMENT_TYPES),
  is_internship: z.boolean(),
  url: z.url(),
  posted_at: z.iso.datetime().nullable(),
});

/**
 * The response this route sends, checked before it is: a role has already passed
 * `jobPostingInputSchema` on its way into Postgres, per CLAUDE.md on scraped data being
 * hostile, but this is the boundary the wire shape itself is guarded at, the same discipline
 * every other external edge in this repo keeps.
 */
const responseSchema = z.object({
  roles: z.array(roleWireSchema),
  has_board: z.boolean(),
});

/** `title` and `location` are run through `wireText` per Ticket #481: ingest already sanitises
 * both, but this is the guard for a row an ingest run or the backfill has not reached yet. */
function toJson(role: OpenRole) {
  return {
    title: wireText(role.title),
    location: wireTextNullable(role.location),
    employment_type: role.employmentType,
    is_internship: role.isInternship,
    url: role.url,
    posted_at: role.postedAt === null ? null : role.postedAt.toISOString(),
  };
}

/**
 * One Company Profile's Open roles, for the card's Roles tab: every open posting on its board
 * or a Sibling's, newest first, plus `has_board` — whether the Company Profile or any Sibling
 * has a `job_boards` row at all, which is what the tab reads to tell "this board lists nothing
 * open" apart from "this company's site links no board". See `readOpenRoles` and
 * `readHasJobBoard` in `db/open-roles.ts`.
 *
 * 404 for a Profile id nothing in the Catalogue has — unlike `GET /api/profiles/:id/events`,
 * which answers with no items for one, because the Roles tab needs to tell that apart from a
 * real company with no open roles rather than read both the same way.
 *
 * An Archived Company Profile is one of those ids, as far as this route is concerned: hidden
 * from the app means answering about it the way the route answers about a company that is not
 * there, rather than with an empty board it does have. The `exists` check below carries
 * `notArchived` for that, and `readOpenRoles` and `readHasJobBoard` carry it too, so a caller
 * reaching them another way gets the same answer. See docs/adr/0031.
 */
export const GET = authenticated<RolesContext>(
  async (_request, user, context) => {
    const params = paramsSchema.safeParse(await context.params);

    if (!params.success) {
      return unprocessable(params.error);
    }

    const result = await asUser(getDb(), user.id, async (tx) => {
      const [exists] = await tx
        .select({ id: profiles.id })
        .from(profiles)
        .where(and(eq(profiles.id, params.data.id), notArchived))
        .limit(1);

      if (exists === undefined) {
        return null;
      }

      const [roles, hasBoard] = await Promise.all([
        readOpenRoles(tx, params.data.id),
        readHasJobBoard(tx, params.data.id),
      ]);

      return { roles, hasBoard };
    });

    if (result === null) {
      return notFound();
    }

    return Response.json(
      responseSchema.parse({
        roles: result.roles.map(toJson),
        has_board: result.hasBoard,
      }),
    );
  },
);
