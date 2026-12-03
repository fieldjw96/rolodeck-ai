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

## Running it on a schedule

`.github/workflows/coverage-report.yml`, named **Coverage report**, runs it against production
every Monday at 17:00 UTC — after that day's weekly Sources and after the 16:10 freshness check
(`ingest-freshness.yml`) — and can also be run by hand from the Actions tab
(`workflow_dispatch`). Read the result on the run itself: its job summary holds the same
Markdown `npm run report:coverage` prints to stdout, and its `coverage-report` artifact holds
the JSON, kept for 90 days.

It is a second reader of `ROLODECK_INGEST_DATABASE_URL` through this same read-only report —
nothing new to grant, and nothing it does writes to the database. It is not an ingest Source: it
does not call `ingest-run.yml`, and `ingestSources()` in `lib/ingest/workflow-schedules.ts` does
not list it.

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

For weeks k = 0..3, the number of **Events** — not rows — whose `start_date` falls in
`[today + 7k, today + 7k + 7)`, where `today = diaryToday(now)`, passing the same area and title
filters `readDiary` applies for area `"Bay Area"` to a reader with no Keeps — `isOnlineLocation`,
`matchesAreaCity` and `excludedByTitle`, exported from `db/events.ts` and reused rather than
restated. With no Keeps, the "unless a Kept company attends it" half of the title rule can never
fire, so what is left is "not an excluded title". Each week also reports how many of those Events
state a `location` with a field naming a Bay Area city; an Event with no location at all is
counted in the week and not in that column.

The Listings in the window are grouped by `resolveEvents` and each group counted once, with the
same preference and the same blank-filling `readDiary` applies, so an Event two Sources
cross-listed is one Event in its week rather than two or three (ADR 0033). It is counted in
TypeScript for that reason: the identity rules are a pure function over rows, and a second
description of them in SQL could only drift from the one the Diary reads. The week is the shown
Listing's `start_date`, and the Bay Area column asks `eventCitiesOf` about the shown `location`,
which can have been filled from a sibling Listing — `db/events.test.ts` holds that function and
`matchesAreaCity` to the same answers.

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
- **`duplicate_event_groups`** — the events-side counterpart of `sibling_groups`: groups of two or
  more `events` rows that `resolveEvents` joins, which the Diary and a card's Events tab collapse
  on read (ADR 0033). One Event two Sources listed is one group; so is one Source listing it twice
  under two URLs, which is what `db/fixtures/cerebral-valley-sf.html` does.
- **`duplicate_event_rows`** — how many extra rows those groups hold: the sum of their sizes less
  their number. Three Listings of one Event and two of another is 2 groups and 3 rows.
  Counted over the whole `events` table, with none of the Diary's filters, so it says how much
  cross-listing the Sources are doing rather than how much of it a reader would have met.
  Both figures are two numbers and nothing else: no Event name, URL or id reaches the report.
- **`growth_stage`** — Company Profiles at Stage `growth`, labelled in the output as a proxy for a
  public or acquired company, because exit status is not stored. Recording one is Ticket #385.
  Still a proxy, and still not an exit flag, after ADR 0031: `archived_reason` says the app hides
  a row and why that was decided, which is a different fact from "this company has exited", and
  nothing reads `growth` as an exit.
- **`archived`** — Company Profiles with `archived_at` set: hidden from every signed-in read and
  not deleted (ADR 0031).
- **`archived_companies`** — of the Companies, by the same `company_id` grouping the Deck
  collapses Siblings on, how many have _every_ one of their Company Profiles archived, and so are
  hidden as companies. Always at most `archived`, and the gap between the two is the number worth
  reading: it is the companies that kept their record because a live Source had also found them
  and lost only their Retired Source's row.
- **Both of those by `archived_reason`**, one pair of rows per reason in the vocabulary's own
  order, zeroes included — a reason missing from the table would read as a bug in the report. A
  reason slug names a decision, not a company, exactly as a Source slug names a pipeline.
  `profiles` per reason sums to `archived`, because a row holds one reason. **Companies per
  reason can sum to more than `archived_companies`**, because a Company whose Retired Source's
  Sibling the migration archived and whose live Sibling a Source later stated had exited is
  counted under each of the two.

The Archived counts are the only ones here that are _about_ what the app hides. Every other count
in this section is of the whole Catalogue, Archived rows included, for the reason the first bullet
gives.

## What this does not do

- It does not check whether a website resolves. That needs a network fetch per company, which is
  a different kind of tool.
- It does not read or act on a Source's stated exit status. Rejecting one at ingest is Ticket
  #389's, and archiving a company already stored when a Source states one is ADR 0031's; this
  report counts the result and decides nothing.
- It writes nothing, migrates nothing, and changes neither how the Deck ranks nor how the Diary
  filters. `readDeckPage` and `readDiary` behave exactly as they did; what the Ticket that added
  this report added to `db/deck.ts` and `db/events.ts` is the word `export`, and ADR 0033 added
  one more — `attendanceCount`, so the report chooses the same Listing of an Event the Diary
  shows.
