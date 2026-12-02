---
status: accepted
---

# A stated Bay Area excludes known non-Bay-Area companies from the Deck

On 1 Dec 2026, testing the live app as `dev.rolodeck.test@gmail.com` with Area set to Bay Area,
Jack found Stockholm, two Los Angeles companies and a Kitchener company starting around card 20
— `DEFAULT_PAGE_SIZE` — and 11 companies with no location after them. That is what docs/adr/0011
specifies: Area only adds `DECK_RANK_WEIGHTS.area` (1), it does not hide anyone. Jack approved a
fix: a Bay Area Deck should not deal a company it already knows is somewhere else.

**When a User Profile's `area` is `"Bay Area"`, a Company Profile known to be outside the Bay
Area is omitted from the Deck, not merely sorted last.**

**Unknown location is kept.** A company whose location nobody has stated is not a known miss —
`isBayArea(null)` in `lib/location/bay-area.ts` is already documented as "not a Bay Area
location, but not a claim that it definitely isn't one either" — and this Catalogue has plenty of
them. Dropping them would shrink a Bay Area recruiting Deck for a missing field, not for a known
miss. They stay, ranked after Bay Area companies by the area weight that already existed.

**The filter and the ranking both use the location the card shows: the filled `location`** —
the row's own value, or the newest Sibling's where it has none (`filled` in `db/deck.ts`,
`deckColumns`'s comment). A card that displays Stockholm must not be dealt as unknown-location
just because the winning row's own `location` happens to be null, and a card that displays San
Francisco must get the area bonus even when the winning row's own `location` is null. Ranking on
the row's own `location`, which 0011 and `deckColumns` did until now, is rejected for both the
filter and the score: the two have to agree with each other and with what is on the card, or a
Bay Area Deck could both admit and refuse the same card depending which of its fields happened to
carry the value.

**`area === null` (Not set) is unchanged.** No location filter, no area term, newest-first among
whatever else ranks. Sectors and Stages still rank rather than filter. `excluded_sectors` and
Retired Sources stay the other two omissions.

This amends docs/adr/0011, whose own front matter now names this ADR.

## What changed in the code

`db/deck.ts` gains `dealableByArea(db, userProfile)`, built the same way `fromLiveSource` is
built in `db/retired-sources.ts`: one predicate, used everywhere a Deck is assembled, rather than
a rule restated per caller. It sits in `readDeckPage`'s `dealable` `where` beside the excluded-
Sector clause and `fromLiveSource`, **before** the one-card-per-company `sibling_rank` window —
the same position docs/adr/0024 and docs/adr/0025 give their own omissions, for the same reason:
a Sibling known to be out of area must not hide a Sibling whose filled location is in the Bay
Area or unknown.

`deckScore`'s area term reads `filledLocationCity`, the filled location read the way
`locationCity` already reads the row's own, instead of `locationCity` itself. `deckScore` now
takes `db` as its first argument, for that one term's correlated Sibling subquery; `db/coverage.ts`'s
`readPersonaDeck`, the only other caller, passes it the way it already passes `db` to everything
else it builds.

`readPersonaDeck` gains the same `dealableByArea` clause at the same point, for the reason
docs/adr/0025 gives for mirroring `fromLiveSource` there: the coverage report measures the Deck
the app actually deals, and the parity test in `db/coverage.test.ts` — every persona's reported
Deck is exactly the set `readDeckPage` deals — would fail the moment the two diverged. All four
shipped personas state `area: "Bay Area"` (`lib/coverage/personas.ts`), so without this the
report would have started counting Austin and Los Angeles cards the real Deck no longer deals.

`dealableByArea` returns `undefined` rather than consulting `citiesInArea(null)`'s empty list
when `area` is null. An empty `inArray` is `false` for every row, and `or`ing it with "is the
filled city null" would exclude every company with a _known_ location the moment no area was
stated — exactly backwards from "Not set filters nothing." So a never-stated area skips the
clause outright rather than leaning on a list that happens to be empty.

`BAY_AREA_CITIES`, `cityOf` and `isBayArea` in `lib/location/bay-area.ts` are unchanged: this is
a new place that reads them, not a new answer to what they already answer.

## Considered Options

**Leave Area as rank-only and widen `BAY_AREA_CITIES` or fix ingest instead.** Rejected: Stockholm,
Los Angeles and Kitchener are correctly _not_ Bay Area cities. The Deck dealt them not because the
list was wrong but because 0011 never asked it to exclude anyone for location. Widening the list
would make the product's own central claim — "this is a Bay Area Deck" — wrong instead of
incomplete.

**Exclude unknown-location companies too, so a Bay Area Deck only ever contains confirmed Bay
Area cards.** Rejected for the reason given above: null is not a claim of absence, and plenty of
honest Catalogue rows simply have no stated location yet. Excluding them punishes a missing field
the same as a known miss, and does so on a scale — most of the "11 companies with no location"
the finding itself called out — that a deliberate decision, not a side effect, should draw.

**Filter on the row's own `location` rather than the filled one.** Rejected: it is not what the
card shows, and `deckColumns`'s comment on `filled` already says a filled field never moves a
card for ranking purposes today, which this would silently keep being true for the area term
while becoming false for the filter — two different answers to "is this card Bay Area?" from one
Deck.

**Filter after the `sibling_rank` window, rather than before.** Rejected for the same reason
docs/adr/0024 and docs/adr/0025 reject it for their own omissions: it would make a company whose
best-ranked Sibling is a known non-Bay-Area row disappear even when another Sibling's filled
location is Bay Area or unknown, rather than dealing it under that Sibling.

**Score the area term in TypeScript, after fetching the filled location some other way.**
Rejected for the reason 0011 already gives for scoring in SQL at all: it would mean reading every
undecided row in the Catalogue per page rather than letting Postgres do the filtering and the
ordering together.

## Consequences

A Bay Area Deck is shorter than it was: every company a Source states a non-Bay-Area location for
no longer appears at all, where it used to appear last. `db/coverage.test.ts`'s parity tests, and
the coverage report's persona Deck counts, drop by the same companies for the same reason. Nothing
else changes: the Watchlist, News, the Diary, search and ingest all read `profiles` directly or
through predicates this ADR does not touch, and a company already Kept stays on the Watchlist
however this filter now treats its Deck card.

A cursor issued before this change still decodes and still orders correctly: the cursor's
`(score, created_at, id)` tuple does not change shape, and `deckScore`'s area term returns the
same 0 or `DECK_RANK_WEIGHTS.area` it always did for any row that survives the new filter. Only
the set of rows the filter admits is different.
