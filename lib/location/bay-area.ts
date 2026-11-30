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
 * is missing is a reason to add a line here, not to fall back to fuzzy matching.
 */
const BAY_AREA_CITIES: ReadonlySet<string> = new Set([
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
 * A `location` reads "City, ST" per `db/profile-input.ts`; the city is everything before the
 * first comma. A location with no comma at all — a bare state, the fallback
 * `lib/ingest/sec-form-d.ts` writes when a filing states no city — has no city to check, and
 * is answered `false` rather than guessed at.
 *
 * An Event's `location` is not a Profile's: Techmeme states plenty of bare cities with no
 * comma at all — "San Francisco", "London" — and those name a city same as "City, ST" does.
 * There is no bare-state fallback for an Event to be confused with, so the Diary's own
 * `eventCitiesOf` below reads a bare string as the city rather than as "no city", deliberately
 * disagreeing with this function.
 */
function cityOf(location: string): string | undefined {
  const [city, rest] = location.split(",", 2);

  return rest === undefined ? undefined : city?.trim().toLowerCase();
}

/**
 * Whether `location` names a Bay Area city. Null — a Profile whose location is unknown — is
 * `false` rather than an error: it is not a Bay Area location, but it is not a claim that it
 * definitely isn't one either, which is exactly why the field is nullable at all.
 */
export function isBayArea(location: string | null): boolean {
  if (location === null) {
    return false;
  }

  const city = cityOf(location);

  return city !== undefined && BAY_AREA_CITIES.has(city);
}

/**
 * The cities a User Profile's `area` stands for, so the Deck can rank on it inside Postgres
 * rather than calling `isBayArea` on every row in TypeScript. `db/deck.ts` reproduces
 * `cityOf` in SQL against this list, and `db/deck-ranking.test.ts` holds the two to the same
 * answers.
 *
 * "Bay Area" is the one area with a list. Any other area is empty — it matches no Company
 * Profile rather than raising — because `area` is free text and a User who types somewhere
 * this module does not know should get the Deck unranked by place, not an error.
 *
 * Null is the same answer for a different reason: a User who has stated no area at all, which
 * `user_profiles.area` can now hold. Taking it here rather than making every caller guard
 * keeps "unstated ranks by nothing" in one place.
 */
export function citiesInArea(area: string | null): readonly string[] {
  return area?.trim().toLowerCase() === "bay area" ? [...BAY_AREA_CITIES] : [];
}

/**
 * Every comma-separated field of an Event's `location`, trimmed and lower-cased, empty fields
 * dropped, in the order the Source stated them. A bare string with no comma is the one field
 * itself: see the note on `cityOf` for why an Event has no bare-state case to guard against.
 *
 * A Company Profile's `cityOf` reads only the first field because `location` there is
 * structured — "City, ST" per `db/profile-input.ts` — so the city is always in that position
 * and a later field is always the state. An Event's `location` carries no such structure: Luma
 * states "Venue, City" and Techmeme states free text, so the city a Source meant can be in any
 * field, and the Diary has to check all of them rather than assume the first is it. `db/events.ts`
 * reproduces this in SQL, and `db/events.test.ts` holds the two to the same answers, the way
 * `db/deck-ranking.test.ts` does for `cityOf`.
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
