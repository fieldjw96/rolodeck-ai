# Deck coverage

Nobody can say how good the Deck is for a real student by looking at it. This report says it as
a number: for four fixed persona User Profiles, how many companies each one's Deck holds and how
many of them carry what a student needs to act — a website, a location, Founders, a real Sector
and Stage, recent News and an upcoming Event. Re-run it after a change to the Catalogue and
"better data" becomes a figure that moved.

It is read-only and reports aggregates only. It never names a company.

## Running it

```
ROLODECK_INGEST_DATABASE_URL=... npm run report:coverage
ROLODECK_INGEST_DATABASE_URL=... npm run report:coverage -- --json coverage-report.json
ROLODECK_INGEST_DATABASE_URL=... npm run report:coverage -- --persona devtools-infra
```

The Markdown goes to stdout. `--json <path>` writes the same data, as JSON, to `<path>` as well;
it always parses with `coverageReportSchema` in `lib/coverage/report.ts`. `--persona <id>` limits
the report to one persona, and an id that is not one exits non-zero naming the ids that are. A
connection that fails exits non-zero with `describeFailure`, the same way
`npm run measure:profile-duplicates` does.

Nothing runs this on a schedule. That is Ticket #386.

## Read-only, through `rolodeck_ingest`

The report connects with `getIngestDb()` and so as the `rolodeck_ingest` role (ADR 0013), and
runs every query inside `readOnly` — a transaction Postgres itself holds read-only, so an
`INSERT`, `UPDATE` or `DELETE` added here later fails loudly rather than mutating production,
whatever grants the role holds.

That role is also why the report cannot leak anything personal. It can select `profiles`,
`news_items`, `events` and `event_attendances`, and it holds no grant at all on `swipes`,
`user_profiles` or `auth.users` — a missing grant is refused before RLS is ever consulted. So a
query here that reached for a User's own data would fail rather than answer, and
`db/coverage.test.ts` runs the whole report as that role on a scratch database to prove it does
not. This uses the role's existing grants and widens nothing, so there is no ADR change.

The app's own role (ADR 0005) is the wrong shape for this: it reaches a table only through
`asUser()`, for one User at a time, and these are Catalogue-wide aggregates for a reader who does
not exist.

The output carries counts, percentages, persona ids and descriptions, Source slugs and dates,
and nothing else — no company name, website, URL, Founder, id or email. A test asserts that
against a seeded Catalogue in both outputs rather than leaving it as an intention.

## The four personas

They are config, in `lib/coverage/personas.ts`, and they do not move: a number is only comparable
across runs if the reader it was measured for is the same reader. Each states `area: "Bay Area"`
and excludes no Sector, and each `userProfile` passes `userProfileInputSchema` — the same
boundary a real save from the settings page goes through.

| Persona                  | Sectors                                  | Stages                                          |
| ------------------------ | ---------------------------------------- | ----------------------------------------------- |
| `mba-product-ai-fintech` | `ai-ml`, `fintech`                       | `seed`, `series-a`, `series-b-plus`             |
| `climate-hardware`       | `climate-energy`, `hardware-robotics`    | `pre-seed`, `seed`, `series-a`, `series-b-plus` |
| `devtools-infra`         | `developer-tools`, `data-infrastructure` | `seed`, `series-a`, `series-b-plus`             |
| `consumer-health`        | `consumer-marketplace`, `health-bio`     | `seed`, `series-a`, `series-b-plus`             |

None of them states every Stage. That matters: `deckScore` drops the Stage term altogether for a
User Profile that states all of them, for the reason `statesEveryStage` in `db/deck.ts` explains,
so a persona that checked every box would be measuring a Deck ranked by Sector and area alone.

## What the Deck is, here

The same Deck the app deals, minus the paging and minus the swipes. For a persona it is every
Company Profile not in a Sector that persona excludes and not from a **Retired Source**, ranked
by `deckScore` — `db/deck.ts`'s own exported scoring function, not a second copy of it — with one
card per `name_key`: the Sibling
the same `(score, created_at, id)` window `readDeckPage` uses picks, and the rest not dealt. The
order is those same three columns. There is no swipe clause, because a persona has swiped nothing
and the role this runs as could not read a swipe if it had.

Both exclusions are applied _before_ that window, exactly where `readDeckPage` applies them, so a
company a Retired Source and a live Source both found is counted under the live Source's row
rather than dropping out of the report. `sec-form-d` and `show-hn` are the Retired Sources; see
ADR 0025. Their rows are still Catalogue, so Catalogue health below still counts them.

`db/coverage.test.ts` holds this to `readDeckPage` directly: for every persona, paging the real
Deck to its end yields exactly the set of ids the report counts, and its first fifty ids, in
order, are the report's `top50` cohort. Those parity tests are what stop the report measuring a
Deck the app does not deal.

## The three cohorts

Each is a denominator of its own.

- **`deck`** — the whole Deck above.
- **`matching`** — the Deck companies whose Sector is one of the persona's and whose Stage is one
  of the persona's. The Deck ranks rather than filters (ADR 0011), so this is the part of it the
  persona actually asked for.
- **`top50`** — the first fifty companies in Deck order, or all of them where there are fewer.
  What a reader sees in one sitting, which is the cohort that says whether the ranking is putting
  the usable cards first.

A cohort with a count of 0 reports `null` percentages, never `NaN` and never 0: "none of nothing"
is not a coverage figure. Percentages are rounded to one decimal place.

## The measures

Per cohort, the count and percentage of companies with each of:

| Measure             | What it counts                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `website`           | A non-null `website` on the dealt Company Profile or on any of its Siblings — the same fill the dealt card applies.                                        |
| `location`          | A non-null `location`, dealt or filled the same way.                                                                                                       |
| `founders`          | A non-null `founders`, dealt or filled the same way.                                                                                                       |
| `bay_area_location` | The first comma-separated field of that filled location — `locationCity`'s rule — is a city `citiesInArea("Bay Area")` lists.                              |
| `sector_known`      | The dealt Company Profile's Sector is not `other`.                                                                                                         |
| `stage_known`       | Its Stage is not `not-stated`.                                                                                                                             |
| `recent_news`       | Some `news_items` row for the company or a Sibling has `confidence >= NEWS_DISPLAY_THRESHOLD` and `published_at` in the 90 days before the report's `now`. |
| `upcoming_event`    | Some `event_attendances` row for the company or a Sibling names an Event whose `coalesce(end_date, start_date)` is on or after `diaryToday(now)`.          |

The fill is read per company rather than per row, with no Sector exclusion applied to it, because
`filled` in `db/deck.ts` fills from a Sibling without consulting the Sector either: two Sources
can place one company in different Sectors, and the card still shows the website the excluded row
stated.

## Bay Area Events per week

Computed once, not per persona: the Diary filters by area and title and never by Sector or Stage,
so every persona reads the same Events.

For weeks k = 0..3, the number of Events whose `start_date` falls in
`[today + 7k, today + 7k + 7)`, where `today = diaryToday(now)`, passing the same area and title
filters `readDiary` applies for area `"Bay Area"` to a reader with no Keeps — `isOnlineLocation`,
`matchesAreaCity` and `excludedByTitle`, exported from `db/events.ts` and reused rather than
restated. With no Keeps, the "unless a Kept company attends it" half of the title rule can never
fire, so what is left is "not an excluded title". Each week also reports how many of those Events
state a `location` with a field naming a Bay Area city; an Event with no location at all is
counted in the week and not in that column.

The four weeks tile `[today, today + 28)` **by `start_date`**. An Event already under way on
`today` — one that started earlier and has not ended — is in the Diary and in none of these
weeks. That is deliberate: these are weeks of Events _starting_, which is what "is there anything
to go to next week" asks. `db/coverage.test.ts` holds the union of the four weeks to `readDiary`'s
own upcoming Events starting inside those 28 days, and records that one disagreement separately.

## Catalogue health

Computed once.

- **Company Profiles**, **distinct `name_key`s**, and **Company Profiles per Source**, by Source
  slug. Every count here is of the whole Catalogue, Retired Sources included, and the per-Source
  table still names them: retiring a Source leaves its rows where they are, so hiding them would
  stop this saying how much of the Catalogue is no longer dealt.
- **`sibling_groups`** — `name_key`s held by more than one Company Profile: one company more than
  one Source found, which the Deck, the Watchlist and the News page collapse on read (ADR 0024).
  Reuses `measureProfileDuplicates`, whose "worst offenders" are the `name_key`s under more than
  one Source — the same set, because `profiles_source_name_key_idx` makes `(source, name_key)`
  unique and so two rows with one `name_key` cannot share a Source.
- **`shared_website_groups`** — likely duplicates that are _not_ collapsed: website hosts shared
  by two or more distinct `name_key`s. A host is the `website` with its scheme and path dropped,
  lower-cased, and a leading `www.` stripped; a null `website` is ignored. Two Siblings sharing a
  website are one `name_key` and so are not one of these.
- **`growth_stage`** — Company Profiles at Stage `growth`, labelled in the output as a proxy for a
  public or acquired company, because exit status is not stored. Recording one is Ticket #385.

## What this does not do

- It does not check whether a website resolves. That needs a network fetch per company, which is
  a different kind of tool.
- It does not read or act on a Source's stated exit status (Ticket #385).
- It writes nothing, migrates nothing, and changes neither how the Deck ranks nor how the Diary
  filters. `readDeckPage` and `readDiary` behave exactly as they did; what this Ticket added to
  `db/deck.ts` and `db/events.ts` is the word `export`.
