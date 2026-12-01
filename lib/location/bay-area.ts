/**
 * Whether a Company Profile's `location` is in the Bay Area — the product's central claim,
 * per CLAUDE.md, and otherwise unenforceable once `location` is free text. The Deck ranks
 * on it through `citiesInArea` below, so ranking has something fixed to call rather than a
 * scattered string match. See docs/adr/0011.
 *
 * A criterion on cities rather than counties, because `location` is stored as a human-
 * readable place — "San Francisco, CA" — not as a county, and a criterion cannot consult a
 * county no Source ever stated. Los Angeles is the case that matters: it passes the EDGAR
 * `CALIFORNIA` filter in `lib/ingest/edgar.ts` and is not the Bay Area, which is why this is
 * a named, checkable list rather than "does the state say CA".
 *
 * Covers the incorporated cities and well-known towns of the Bay Area's nine counties —
 * Alameda, Contra Costa, Marin, Napa, San Francisco, San Mateo, Santa Clara, Solano and
 * Sonoma — rather than every unincorporated place; a real Source naming somewhere this list
 * is missing is a reason to add a line here, not to fall back to fuzzy matching. The region's
 * own name is a member too, for the one Source (Afore) that states that rather than a city.
 *
 * Exported for one reader beyond this file: `reducedEventTitle` in
 * `lib/ingest/event-identity.ts` drops a trailing place name from an Event's title, so that
 * "Agentics Foundation San Francisco" and "Agentics Foundation Meetup" are one Event
 * (docs/adr/0033). It reads this list rather than keeping a second one, for the reason the list
 * exists at all: there is one answer in this codebase to "is that a Bay Area place".
 */
export const BAY_AREA_CITIES: ReadonlySet<string> = new Set([
  // A Source's own name for the region, rather than a city within it — Afore's portfolio page
  // states "Bay Area" itself, not a city, for a little over half its companies. Ticket #403.
  "bay area",
  "sf bay area",
  "san francisco bay area",

  // San Francisco County
  "san francisco",

  // San Mateo County
  "san mateo",
  "redwood city",
  "south san francisco",
  "daly city",
  "san bruno",
  "burlingame",
  "millbrae",
  "foster city",
  "belmont",
  "san carlos",
  "menlo park",
  "east palo alto",
  "half moon bay",
  "pacifica",
  "brisbane",
  "atherton",
  "woodside",
  "portola valley",
  "hillsborough",

  // Santa Clara County
  "san jose",
  "palo alto",
  "mountain view",
  "sunnyvale",
  "santa clara",
  "cupertino",
  "milpitas",
  "campbell",
  "los gatos",
  "saratoga",
  "los altos",
  "los altos hills",
  "morgan hill",
  "gilroy",
  "monte sereno",

  // Alameda County
  "oakland",
  "berkeley",
  "fremont",
  "hayward",
  "alameda",
  "san leandro",
  "pleasanton",
  "livermore",
  "union city",
  "newark",
  "dublin",
  "emeryville",
  "albany",
  "piedmont",
  "castro valley",

  // Contra Costa County
  "concord",
  "richmond",
  "walnut creek",
  "antioch",
  "san ramon",
  "pittsburg",
  "martinez",
  "pleasant hill",
  "el cerrito",
  "danville",
  "lafayette",
  "orinda",
  "moraga",
  "san pablo",
  "hercules",
  "pinole",
  "brentwood",
  "oakley",

  // Marin County
  "san rafael",
  "novato",
  "sausalito",
  "mill valley",
  "tiburon",
  "larkspur",
  "san anselmo",
  "fairfax",
  "corte madera",
  "belvedere",

  // Napa County
  "napa",
  "american canyon",
  "st. helena",
  "saint helena",
  "calistoga",
  "yountville",

  // Solano County
  "vallejo",
  "fairfield",
  "vacaville",
  "benicia",
  "suisun city",
  "dixon",

  // Sonoma County
  "santa rosa",
  "petaluma",
  "rohnert park",
  "sonoma",
  "windsor",
  "cotati",
  "sebastopol",
  "cloverdale",
  "healdsburg",
]);

/**
 * A `location` reads "City, ST" per `db/profile-input.ts`, so the city is everything before
 * the first comma. A location with no comma at all — Y Combinator and South Park Commons both
 * state a bare city with no state beside it, same as the SEC Form D no-city fallback states a
 * bare state with no city beside it — has nothing after a comma to be a state, so the whole
 * trimmed, lower-cased text is read as the city.
 *
 * An Event's `location` is not a Profile's: see `eventCitiesOf` below for the one way they
 * still disagree.
 */
function cityOf(location: string): string {
  return location.split(",", 1)[0]!.trim().toLowerCase();
}

/**
 * Whether `location` names a Bay Area city. Null — a Profile whose location is unknown — is
 * `false` rather than an error: it is not a Bay Area location, but it is not a claim that it
 * definitely isn't one either, which is exactly why the field is nullable at all.
 */
export function isBayArea(location: string | null): boolean {
  return location !== null && BAY_AREA_CITIES.has(cityOf(location));
}

/**
 * The one spelling of the one area this app offers. Every other place in the codebase that
 * means "the Bay Area, as a User Profile's stated area" says it by naming this constant, so
 * the string exists once: `db/schema.ts`'s check constraint, `db/events.ts`'s
 * `DIARY_DEFAULT_AREA`, `db/user-profile-input.ts`'s boundary, and the settings page's radio.
 */
export const BAY_AREA = "Bay Area";

/**
 * The Bay Area's own clock, and so the Diary's: where "today" is for deciding which Events are
 * past, and what a timestamp an events Source states in UTC has to be read in to get the
 * calendar date and the clock time a person in the room would call it.
 *
 * One home rather than two, because the two callers would otherwise disagree in the one case
 * that matters. `diaryToday` in `db/events.ts` turns the day over at midnight here rather than
 * at midnight UTC — which would hide a San Francisco Event at 5pm on the day it happens — and
 * `pacificDateAndTime` in `lib/ingest/cerebral-valley.ts` reads a `…T02:00:00.000Z` start as
 * 18:00 the previous day, which is the same midnight seen from the other side.
 *
 * It lives here rather than beside either caller because it is a fact about the one area this
 * app offers, like `BAY_AREA` and `BAY_AREA_CITIES` above, and because a pure ingest parser must
 * be able to read it without importing the database layer.
 */
export const BAY_AREA_TIME_ZONE = "America/Los_Angeles";

/**
 * Every area a User Profile may state. One today, and deliberately a list rather than a lone
 * constant: a second area later is one more literal here — picked up by the Zod boundary, the
 * check constraint and the settings form at once — rather than a type change. "Not stated" is
 * not a member: it is `null`, which the column holds and `citiesInArea` takes below.
 *
 * There is no worldwide or "Anywhere" area. Jack chose not to offer one: see Ticket #375.
 */
export const AREA_VALUES = [BAY_AREA] as const;

/** A User Profile's stated area. Not stating one is `null`, not a member of this type. */
export type Area = (typeof AREA_VALUES)[number];

/**
 * The cities a User Profile's `area` stands for, so the Deck can rank on it inside Postgres
 * rather than calling `isBayArea` on every row in TypeScript. `db/deck.ts` reproduces
 * `cityOf` in SQL against this list, and `db/deck-ranking.test.ts` holds the two to the same
 * answers.
 *
 * `area` is a choice from `AREA_VALUES`, not free text, so there is no unrecognised spelling to
 * answer for and nothing to trim or case-fold: the Zod boundary and
 * `user_profiles_area_is_controlled` both refuse anything but a member of that list, and
 * migration `0019_area_is_a_choice` rewrote the rows that predate them. It used to answer any
 * string, which meant a User who typed "San Francisco" got an unranked Deck and — worse — a
 * worldwide Diary, so stating an area was worse than stating nothing.
 *
 * Null is the empty list: a User who has stated no area at all, which `user_profiles.area`
 * holds for most of them. Taking it here rather than making every caller guard keeps "unstated
 * ranks by nothing" in one place. The Diary makes the opposite choice for itself, by passing
 * `DIARY_DEFAULT_AREA` rather than null; see `readDiary` in `db/events.ts`.
 */
export function citiesInArea(area: Area | null): readonly string[] {
  return area === BAY_AREA ? [...BAY_AREA_CITIES] : [];
}

/**
 * Every comma-separated field of an Event's `location`, trimmed and lower-cased, empty fields
 * dropped, in the order the Source stated them. A bare string with no comma is the one field
 * itself, same as `cityOf` reads it.
 *
 * The only difference between the two: `cityOf` reads a Company Profile's `location` as
 * structured — "City, ST" per `db/profile-input.ts` — so the city is always the first field
 * and a later field is always the state, and only the first is read. An Event's `location`
 * carries no such structure: Luma states "Venue, City" and Techmeme states free text, so the
 * city a Source meant can be in any field, and the Diary has to check all of them rather than
 * assume the first is it. `db/events.ts` reproduces this in SQL, and `db/events.test.ts` holds
 * the two to the same answers, the way `db/deck-ranking.test.ts` does for `cityOf`.
 */
export function eventCitiesOf(location: string): string[] {
  return location
    .split(",")
    .map((field) => field.trim().toLowerCase())
    .filter((field) => field.length > 0);
}

/** What Luma's `VirtualLocation` becomes, and what the Diary reads as stating no venue. */
export const ONLINE_EVENT_LOCATION = "Online";

/**
 * Whether `location` states no venue — "the reader can attend from anywhere" — rather than a
 * venue far away. Luma's own `VirtualLocation` writes `ONLINE_EVENT_LOCATION` through
 * `locationOf` in `lib/ingest/luma-calendar.ts`, and the Diary's `readDiary` in `db/events.ts`
 * reads it back through this same function, so the two cannot drift apart.
 */
export function isOnlineEventLocation(location: string): boolean {
  return location.trim().toLowerCase() === ONLINE_EVENT_LOCATION.toLowerCase();
}
