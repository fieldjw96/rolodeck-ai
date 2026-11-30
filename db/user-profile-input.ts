import { z } from "zod";

import { AREA_VALUES } from "../lib/location/bay-area";
import { sectorSchema, statedStageSchema } from "./profile-input";

/**
 * The one shared boundary schema for a User Profile write: the settings page's `PUT` and
 * nothing else, since the Ticket stores the owner's preferences and does not read them
 * anywhere. Requires all four fields, matching the settings page setting all four at once,
 * rather than a partial update no caller in this Ticket needs.
 */
export const userProfileInputSchema = z
  .strictObject({
    sectors: z.array(sectorSchema),
    // Stated stages only: `not-stated` marks a Source's silence, and is not something to prefer.
    stages: z.array(statedStageSchema),
    // A choice from the closed list, or null for "I have stated no area" — a real answer, and
    // the one a User who skips the first-run screen gives. Not free text: the only spelling the
    // app can honour is `BAY_AREA`'s, and any other string used to be accepted here, stored, and
    // then widen that User's Diary to the whole world. `""` is refused for the same reason it
    // always was — it would be a second spelling of "not stated". The database says the same
    // thing underneath, in `user_profiles_area_is_controlled`; this is where the rejection names
    // the field. See db/schema.ts, docs/adr/0011 and Ticket #375.
    area: z.enum(AREA_VALUES).nullable(),
    excluded_sectors: z.array(sectorSchema),
  })
  .superRefine((value, ctx) => {
    const excluded = new Set(value.excluded_sectors);
    const overlap = value.sectors.filter((sector) => excluded.has(sector));

    // The database's own check constraint guards this too — see
    // `user_profiles_sectors_excluded_disjoint` in `db/schema.ts` — but the boundary is where
    // this Ticket asks the rejection to name the offending field.
    if (overlap.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["excluded_sectors"],
        message: `cannot list a Sector as both stated and excluded: ${overlap.join(", ")}`,
      });
    }
  });

export type UserProfileInput = z.infer<typeof userProfileInputSchema>;
