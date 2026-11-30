-- Hand-written, and placed before the generated ADD CONSTRAINT below on purpose: the
-- constraint would be refused by any row that already holds a value it rejects, and the whole
-- point of this migration is that such rows exist. Drizzle applies one file in one transaction
-- (docs/adr/0014), so if either half fails the schema is unchanged and nothing is half-done.
--
-- `user_profiles.area` was free text, and only the spelling "bay area" ever did anything:
-- `citiesInArea` in lib/location/bay-area.ts answered every other string with no cities, which
-- the Deck read as "rank by nothing" and the Diary read as "filter by nothing" — a worldwide
-- Diary, DreamHack Stockholm and all. So stating an area was worse than stating none. Area is a
-- choice now: 'Bay Area' or NULL. See Ticket #375.
--
-- The rule, which is all this is — no row is named and no count is assumed, so it is the same
-- statement whether it rewrites nothing or everything:
--
--   * an `area` that meant the Bay Area, however it was spelled, becomes the one spelling;
--   * every other non-null `area`, including '', becomes NULL;
--   * NULL stays NULL.
--
-- Unrecognised text becomes NULL rather than 'Bay Area' because NULL is what that row already
-- behaved as. A User whose area read "San Francisco" has had an unranked Deck all along; NULL
-- keeps it exactly so. Mapping them to 'Bay Area' would switch on area ranking at weight 1 and
-- reorder a Deck they never asked to have reordered. What does change for them is their Diary,
-- from worldwide to the Bay Area, which is the fix this Ticket is for.
UPDATE "user_profiles"
   SET "area" = CASE WHEN lower(btrim("area")) = 'bay area' THEN 'Bay Area' END
 WHERE "area" IS NOT NULL
   AND "area" IS DISTINCT FROM 'Bay Area';
--> statement-breakpoint
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_area_is_controlled" CHECK (area is null or area in ('Bay Area'));
