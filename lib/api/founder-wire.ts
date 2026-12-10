import type { Founder } from "../../db/profile-input";
import { wireText } from "./wire-text";

/**
 * A Founder on the wire, `name`/`role`/`bio` run through `wireText` for the reason `toJson` in
 * `app/api/profiles/route.ts` runs every free-text field through it: ingest already sanitises
 * each one, but this is the guard for a row an ingest run or the backfill has not reached yet.
 * Shared by `GET /api/profiles` and `GET /api/search`, the two routes that deal a card carrying
 * Founders.
 */
export function founderToJson(founder: Founder) {
  return {
    ...founder,
    name: wireText(founder.name),
    role: founder.role === undefined ? undefined : wireText(founder.role),
    bio: founder.bio === undefined ? undefined : wireText(founder.bio),
  };
}
