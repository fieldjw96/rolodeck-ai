# Ingest

## Company Sources

`lib/ingest/yc-company-page.ts` turns the HTML of one Y Combinator company page into a
validated `ProfileInput`, or into a rejection naming the single field that stopped it. It
parses and nothing else: it does not fetch, and it does not write. Discovering which companies
exist, and fetching them, is the `ycombinator` Source below. YC's directory listing at
`/companies` is client-rendered, so a plain GET of it holds no companies, and `robots.txt`
disallows `/companies?*`, every URL that pages through it. Neither applies to a company page
itself: a plain GET of `/companies/<slug>` returns the whole record, and YC publishes a sitemap
of every one. YC's Terms go further than `robots.txt` and prohibit scraping outright; ADR 0027
quotes them and records the risk Jack accepts, and the scope `createYcClient` enforces.

Every field it produces carries provenance per field: the source URL, the capture date, and
whether the value was `scraped` or `enriched`. `stage` is the one `enriched` field, because a
company page states headcount but never a funding round. See `docs/adr/0007`.

A page whose own payload states a status other than Active — Public, Acquired or Inactive — is
rejected naming the field `status`, rather than written: a company its own Source says has
exited is not admitted to the Catalogue.

Tests run offline against the pages in `db/fixtures/`, captured with `curl` and committed
byte-for-byte; `.gitattributes` marks them `-text` so no checkout rewrites their newlines.
To add one:

```
curl https://www.ycombinator.com/companies/<slug> -o db/fixtures/yc-<slug>.html
```

and write a `db/fixtures/yc-<slug>.meta.json` beside it recording `sourceUrl` and
`capturedAt`, which is where provenance comes from: the HTML does not carry either. Do not
hand-write a fixture. A parser tested against invented markup proves nothing about the real
page, which is the whole reason these are committed rather than generated.

`npm run ingest:ycombinator` runs the Source live, writing under the slug `ycombinator`. It reads
`https://www.ycombinator.com/companies/sitemap.xml` (`lib/ingest/yc-sitemap.ts`) for every
`/companies/<slug>` page and its `lastmod`, skipping the `/companies/industry/` listings, then
fetches at most 450 pages a run at one request a second through `lib/ingest/yc-fetch.ts`, the
only YC module that touches the network. Which 450 is deterministic: up to 200 pages YC changed
since yesterday, yesterday's before today's so a day's changes are all fetched by the next run
unless YC re-dated more than 200 at once, then a window of 250 of the whole sitemap in slug order
that advances each day, so daily runs walk all ~6200 companies in about 25 days rather than
re-fetching the same ones. A
page that fails to fetch or parse is named by URL and skipped; a sitemap that cannot be read, or
a run where every page failed, exits non-zero. `db/fixtures/yc-sitemap.xml` is the whole
sitemap as captured, and refreshes the same way:

```
curl https://www.ycombinator.com/companies/sitemap.xml -o db/fixtures/yc-sitemap.xml
```

`lib/ingest/speedrun.ts` turns a16z speedrun's own public company list and company pages into
validated `ProfileInput` records, writing under the Source `a16z-speedrun`. Both the list at
`https://speedrun.a16z.com/companies` and a company page at `/companies/<slug>` embed their
record as a plain JSON `__NEXT_DATA__` script tag, server-rendered on first load — unlike YC's
directory, nothing here needs a sitemap or a second discovery step. `parseSpeedrunList` reads
`props.pageProps.list.companies[].slug` for every company the current cohort states (SR007 as
of November 2026; earlier cohorts load client-side from an API this Source never calls, so they
are out of scope); `parseSpeedrunCompany` reads `props.pageProps.company` for one company's
record. Only facts are kept: `name`, the one-liner (never the page's own longer `description`),
`website`, `location` verbatim, a `sector` mapped from the first of the page's own `industries`
`mapSector` maps without falling through, `stage: "not-stated"` (the page states no round, per
`docs/adr/0015`), every stated Founder's name, role, LinkedIn and introduction — truncated to 280
characters and stored as `bio` — and the company's own LinkedIn, X and GitHub. No photograph, no
logo, and no cover image are ever read. Every speedrun Profile's `links.sourcePage` is its own
speedrun page, so `lib/ui/profile-card.tsx`'s Company tab can always link back to it; this is the
one field this Source never leaves absent. Fixtures are `db/fixtures/speedrun-companies.html`
(the list) and two company pages, captured with `curl` and committed byte-for-byte:

```
curl https://speedrun.a16z.com/companies -o db/fixtures/speedrun-companies.html
curl https://speedrun.a16z.com/companies/<slug> -o db/fixtures/speedrun-<slug>.html
```

with a `.meta.json` beside each recording `sourceUrl` and `capturedAt`. `npm run ingest:speedrun`
runs it live: the list once, then every company page it names, through
`lib/ingest/accelerator-fetch.ts` at one request a second to `speedrun.a16z.com` alone — the same
client South Park Commons and AngelPad use, since speedrun needs nothing of its own. It exits
non-zero when the list parses to zero slugs or when every company page fetched fails, and prints
every rejection by name. `speedrun.a16z.com/robots.txt` answered 404 when checked on 30 November
2026, which RFC 9309 2.3.1.3 reads as allowing everything. speedrun's own Terms of Use state
only that the site's content "should not be used, modified, or reproduced without prior written
consent"; Jack decided, the same day, to run this Source on the basis that it stores facts rather
than reproducing the site, and links every Company Profile back to its own speedrun page. No ADR
records that decision; if a16z objects, this Source is frozen the way `docs/adr/0027` describes
for YC's own Terms.

`show-hn` is a **Retired Source** (`docs/adr/0025`): its scheduled workflow is deleted, the
script below still runs by hand, and the Company Profiles a hand run writes are not dealt by the
Deck, gathered for by News or read for a team by the enrichment. The same holds for `sec-form-d`,
whose script is `scripts/ingest-sec-form-d.ts` and whose parser is `lib/ingest/sec-form-d.ts`.
Both stay runnable so their parsers can still be exercised against the live API and EDGAR.

`lib/ingest/show-hn.ts` reads the same way from Algolia's Hacker News Search API instead of a
scraped page: free, keyed, and JSON, so nothing here is scraped or parsed out of markup. A
Show HN post never states funding, so every record gets `stage: "pre-seed"` and `enriched`
provenance on it: an assumption about what Show HN mostly is, not a fact about any one
company, and one a later Source with a real funding round can overwrite. `sector` is read from
the post's own words with a keyword list, and a post whose words match nothing on it is
rejected rather than guessed at. A post linking to a GitHub repository, a video or a blog post
is not a company and is rejected the same way. Its fixtures are single-hit Algolia responses
under `db/fixtures/show-hn-*.json`, captured the same way:

```
curl "https://hn.algolia.com/api/v1/search?tags=story_<id>" -o db/fixtures/show-hn-<slug>.json
```

with a `db/fixtures/show-hn-<slug>.meta.json` beside it recording `query` and `capturedAt`.
`npm run source:show-hn` runs it live, against the real API and a real database, and is not
part of `npm test` or CI for that reason: it needs `ROLODECK_INGEST_DATABASE_URL`, and it exits
non-zero if it inserts nothing.

`scripts/ingest-accelerator-batches.ts` runs five further Sources, each a server-rendered page
(or, for one, seven of them) parsed and nothing else: South Park Commons
(`lib/ingest/south-park-commons.ts`), AngelPad (`lib/ingest/angelpad.ts`), Pear VC
(`lib/ingest/pear.ts`, Ticket #401), Afore Capital (`lib/ingest/afore.ts`, Ticket #403) and
Berkeley SkyDeck (`lib/ingest/skydeck.ts`, Ticket #536). South Park Commons and AngelPad admit
every company at the same point — a fellowship pick, a batch's demo day — so both record
`stage: "pre-seed"` for everything and attribute it `enriched` rather than read it off the page.
Pear and Afore are different: each page states the round a company entered at, so
`parsePearPortfolio` and `parseAforePortfolio` read it through `stageFromRoundName` and attribute
it `scraped`, falling back to `not-stated` (`enriched`) only for an entry that names none — which,
in the 30 Nov 2026 Afore capture, is every entry, because every one of its stage badges carries
`w-condition-invisible`. An entry whose page states it has exited — AngelPad's `data-filter`
carrying `exited`, Pear's `.stages-area` carrying `Acquired` or `IPO`, Afore's `.aquire_tag`
carrying the acquirer's name or a visible `ipo` stage — is a rejection, not a Profile, naming
the field that said so.

Berkeley SkyDeck states no round at all, so every entry gets `stage: "not-stated"`, `enriched`,
the same as South Park Commons and AngelPad — and, per ADR 0015 and the Ticket, `.connect_item`'s
own `series-a-badge` and `series-b-badge` classes are never read as one, because neither carries
visible text saying what it means. `parseSkyDeckBatch` reads one batch page — `.demo_day_item_heading`'s
`h6` for the name, the `a.demo_day_button_item` whose own text is `WEBSITE` (not its sibling
`CONTACT`) for the website, `.demo_day_show_more .content-show-more` for the description, and
`.demo_day_item_country`'s own text, after its first dash, for a sector mapped the same way every
other Source's raw text is. `.demo_day_item_country` states a country, or several, and never a
city, so `location` is left absent for every SkyDeck Profile — ADR 0034 treats that as unknown
rather than as known to be outside the Bay Area. `scripts/ingest-accelerator-batches.ts` runs
batches 16 through 22 — the ones SkyDeck serves as server-rendered HTML as of 12 Dec 2026, batches
14 and 15 list no companies at all, and `/batch23/` was a 404 — all seven writing the one Source
`berkeley-skydeck`; `combineSourceRuns` in `lib/ingest/multi-source-run.ts` is what lets the
run's empty-Source check judge those seven together rather than apart, so one listing nothing
does not fail the run and all seven doing so does.

`npm run ingest:accelerators` runs all five live and writes through
`ROLODECK_INGEST_DATABASE_URL`; their fixtures are captured the same way as YC's own page:

```
curl https://pear.vc/companies/ -o db/fixtures/pear-companies.html
curl https://www.afore.vc/portfolio -o db/fixtures/afore-portfolio.html
curl https://skydeck.berkeley.edu/batch16/ -o db/fixtures/skydeck-batch16.html
```

with a `.meta.json` beside each recording `sourceUrl` and `capturedAt`.

## Writing what a Source parsed

Whatever a Source parses, it persists the same way: `persistProfiles` in `db/ingest.ts` is the
only write path into `profiles`, so a new Source Ticket is about fetching and parsing and
nothing else. It takes records, it never fetches, and returns how many it inserted, how many
it updated, and how many it rejected with the offending field named for each.

Nothing owns a row it writes — a Company Profile is Catalogue, the same row for every User,
per `docs/adr/0019` — and writes are idempotent on
`(source, name_key)`: running a Source again updates the Profiles it wrote last time
rather than dealing the Deck a second card for the same company. `source` is a lowercase slug
naming the Source; `name_key` is the company name case-folded and whitespace-collapsed by
Postgres itself. See `docs/adr/0008` for why the key is that and not something else.

An update takes the incoming scrape's value and provenance for every field except one whose
stored provenance is `jack`: a value a human put there keeps both, however often the Source
runs again. The rule is decided inside the `on conflict` statement itself, not by reading the
row first.

The connection it writes through is its own: `getIngestDb()` in `db/ingest-connection.ts`, as
the `rolodeck_ingest` role, built from `ROLODECK_INGEST_DATABASE_URL` rather than the app's own
`DATABASE_URL`. The app's connection is the `rolodeck_app` role, a member of `authenticated` and
nothing more, on purpose; ingest writes
rows owned by the account rather than by itself, so it needs a role that bypasses RLS on the
tables it writes, and nowhere else.

## Ingest's credential

`ROLODECK_INGEST_DATABASE_URL` logs in as `rolodeck_ingest`, a Postgres role created by
migration `0008_ingest_role`. See `docs/adr/0013` for why it exists and how it is scoped.

**What it may do:** select, insert and update `profiles`, `news_items`, `news_articles`,
`news_profile_coverage`, `news_profile_site_recovery`, `events`, `event_attendances`,
`job_boards` and `job_postings`, bypassing RLS on those nine tables; and delete from
`event_attendances`, which `persistEvents` replaces on every run. It may not update
`news_profile_coverage` or `news_profile_site_recovery` at all, nor an article's `url` or
`searched_for_profile_id`, nor a job board's `profile_id`, nor a posting's `provider`,
`external_id` or `first_seen_at`, nor any row's `id`. See `docs/adr/0029` for the two Open roles
tables, which widened the list without widening the rights: an Open role is closed by setting
`closed_at`, so the role still holds no `DELETE` anywhere but `event_attendances`.

**What it may not:** delete or truncate an Open role; read or write `swipes`, `user_profiles`, or
anything in the `auth` schema;
execute any function at all — `ingest.kept_profile_ids` was the one, and `docs/adr/0022` dropped
it with the `ingest` schema; change a row's `id`; delete or truncate a Company
Profile, an Event or News; create roles or databases; or become any other role.
`db/ingest-role.test.ts` asserts each of those against a real Postgres, and runs
`db/testing/ingest-role-check.sql` to refuse a role the migrations leave any broader. That check
runs in the test suite only: a grant made by hand in the Supabase SQL editor is caught by nothing.

**It is the only database credential that belongs in GitHub Actions repository secrets.**
Scheduled ingest runs there, so this one connection string may be an Actions secret.
`DATABASE_URL` and `SUPABASE_SECRET_KEY` may not: the secret key bypasses RLS outright, and the
app's connection can act as any account it is handed an id for, since `asUser()` takes the id
from the caller rather than from the credential. The one exception is
the deploy workflow's `production` environment, restricted to `main`, which ADR 0014 allows to
hold the migration and app connection strings; see "The workflow's secrets" in `docs/deploying.md`.

Setting it up, once the migration has been applied (by hand, never by a Run):

1. In the Supabase SQL editor, give the role a password:
   `alter role rolodeck_ingest with password '<a long random password>';`
2. Build the connection string from the pooler's, under Project Settings → Database, with
   `rolodeck_ingest.<project-ref>` as the user in place of `postgres.<project-ref>`. The pooler
   is what an IPv4-only host such as a GitHub Actions runner can reach; on a host with IPv6 the
   direct connection works too, with plain `rolodeck_ingest` as the user.
3. Put it in the environment of the machine that runs ingest by hand — a machine-level variable,
   or a file under `C:\agent-secrets`, never a `.env.local` in this OneDrive-synced working
   directory — and, for the scheduled workflows, in the repository's Actions secrets under the
   same name. It is the one database credential allowed there; see `docs/adr/0013`.

`getIngestDb()` refuses a connection string whose user is anything but `rolodeck_ingest`, or that
carries any query parameter but `sslmode`, so pasting the `postgres` one in its place fails on the
first line rather than quietly working. It then asks Postgres `select current_user`, and refuses
to write unless the answer is `rolodeck_ingest`.

## The Diary's events Sources

Events come from named Sources, each tested offline against a capture in `db/fixtures/`.
`techmeme-events` reads Techmeme's own iCalendar feed, which lists conferences and so states no
attendance. Five are Luma calendars, where most of the Diary's Attendance comes from: one parser,
`parseLumaCalendar` in `lib/ingest/luma-calendar.ts`, reads the schema.org JSON-LD every Luma
calendar publishes, and the calendars read are the entries in `LUMA_CALENDARS`: `luma-bond-ai-sf`,
`luma-ai-events-sf`, `luma-silicon-valley-ai-hub`, `luma-frontier-tower-sf` and `luma-bay-area-founders-club`.
Each is its own Source slug, so one calendar going stale cannot hide behind another. **The rule for adding a
sixth is `docs/adr/0030`**, which is its home: a named Bay Area calendar whose Events state an
`organizer` that is a company. An Event's hosting organisations are its stated Attendance, and
nothing else is: a company named only in an Event's prose is not an attendee.

`cerebral-valley-sf` is the one Source that rule does not cover, and `docs/adr/0030` is also the
amendment that admits it. Cerebral Valley publishes a curated, cross-host list of the next ~30
hours of Bay Area AI events as the same JSON-LD `ItemList` shape — so
`lib/ingest/json-ld-events.ts` holds what the two readings share, and
`parseCerebralValleyEvents` in `lib/ingest/cerebral-valley.ts` holds what is this Source's own.
Two things are: the list states its times in UTC rather than in the Event's own offset, so they
are converted to `BAY_AREA_TIME_ZONE` before the day and the clock are read; and only Bay Area
Events are kept, judged on the `addressLocality` the list states, with an online Event kept as
`ONLINE_EVENT_LOCATION`.

The list names no organizer, so Attendance for it is read from each Event's own luma.com page —
`parseLumaEventHosts` in `lib/ingest/luma-event-hosts.ts`, at most `CV_HOST_PAGES_PER_RUN` pages
a run, one request a second, and **no request to any host but `cerebralvalley.ai` and
`luma.com`**: Eventbrite's and Meetup's terms prohibit automated access, so those Events are
written with no Attendance and their URLs are never fetched. A luma.com host becomes an attendee
only when its website host matches a Company Profile's, or when neither states a website and the
names agree; a name that matches while the websites disagree is counted as
`host_website_mismatch`, not linked. The run prints `host_pages_read`, `attendances_stated` and
`host_website_mismatch` under that Source's own summary.

`persistEvents` in `db/events.ts` is the one write path into `events` and `event_attendances`,
idempotent on `(source, external_id)`, and it matches each attendee to Company Profiles
on `name_key`.

The robots positions for the two sites the events Sources read beyond Techmeme, re-checked with
`curl` on 2026-11-30 and recorded in each module's own header:

- **`cerebralvalley.ai/robots.txt`** — the `User-agent: *` group allows `/` and disallows
  `/auth/`, `/api/`, `/profile/create`, `/events/~/`, `/showcase/~/`, `/*.json$`, and URLs
  carrying any of a list of query parameters. `/events/san-francisco` is none of them, and it is
  the one path this Source requests. **`cerebralvalley.ai/terms` is a 404**: the site publishes
  no terms of use beyond that file.
- **`luma.com/robots.txt`** — unchanged from what `lib/ingest/luma-calendar.ts` already records.
  The only group is `User-agent: Googlebot`, disallowing `/social-share`, `/in/`, `/company/`
  and `/session-*`. There is no `User-agent: *` group, so nothing is disallowed to this
  project's client, and both a calendar page and an Event's own `/<slug>` page would be allowed
  even under Googlebot's rules.

The events fixtures refresh the same way the company ones do:

```
curl https://cerebralvalley.ai/events/san-francisco -o db/fixtures/cerebral-valley-sf.html
curl https://luma.com/<slug> -o db/fixtures/luma-event-<slug>.html
```

with a `.meta.json` beside each recording `sourceUrl` and `capturedAt`. Do not hand-write one: a
parser tested against invented markup proves nothing about the real page, and this Source in
particular depends on the real list naming Events on hosts it must never request.

`npm run ingest:events` fetches every Source live and writes through
`ROLODECK_INGEST_DATABASE_URL`, like the Profile Sources. Run those first: an attendee only links
to a Company Profile already in the Deck, and the links fill in on the next run once it is. The
run prints, per Source, how many Events stated a hosting company and how many of those linked, so
a calendar naming companies nobody has Kept reads differently from one naming none at all.

## Scheduled runs

The seven live Sources above are on a schedule in `.github/workflows/`, not run by hand.
`ingest-accelerator-batches.yml` (South Park Commons, AngelPad, Pear VC and Afore Capital —
AngelPad's own `data-filter` carries the token `exited` for a company it says has left the
portfolio, rejected naming `status` the same as a YC page stating one; Pear's own
`.stages-area` carries `Acquired` or `IPO` for one that has, rejected the same way; and Afore's
own `.aquire_tag` carries the acquirer's name for the same reason, rejected naming
`aquire_tag`) and `ingest-speedrun.yml` (a16z speedrun, thirty minutes after the other four so
the five accelerator-shaped Sources do not all start at once) run
weekly, Monday mornings UTC: company Sources change slowly, and those are sites
`lib/ingest/throttle.ts` already asks this project to be polite to. `ingest-events.yml`
and `ingest-news.yml` run daily, since the Diary and News go stale by definition.
`ingest-ycombinator.yml` runs daily too, though YC changes no faster than the other company
Sources: each run fetches one bounded window of its sitemap, and the window only advances a day
at a time. `ingest-openings.yml` runs daily at 09:50 UTC, last of the Sources, because a posting
is open until it is not and a student's question is about today; see "Open roles" below.
`ingest-hn-hiring.yml` runs monthly, at 09:20 UTC on the 2nd, because Hacker News posts one
"Who is hiring?" thread a month and a run on the 1st would read the month before's — December
2026's went up at 16:01 UTC on 1 December. Not
later in the day than either: the freshness check below runs at 16:10 UTC and has to be at least
six hours after the day's last Source. Every one
of them is a
GitHub-hosted runner calling one shared workflow, `ingest-run.yml`, which runs the same `npm
run <script>` documented above and authenticates with the `ROLODECK_INGEST_DATABASE_URL` Actions
secret from "Ingest's credential", never `SUPABASE_SECRET_KEY`. Each workflow's own
`concurrency` group serialises its runs, so a slow weekly run cannot overlap the next.

The two Retired Sources have no workflow at all. Deleting their callers, rather than only
removing their cron, is what retiring them means here: a caller with no `schedule.cron` is
refused by `lib/ingest/workflow-schedules.ts`, because a Source with no cadence cannot be late,
and deleting the file takes the Source out of the freshness check below with no other change.
See `docs/adr/0025`.

Trigger any of them by hand from the Actions tab (Actions → the workflow's name → **Run
workflow**) or with `gh workflow run ingest-ycombinator.yml`; every one of them also carries a
`workflow_dispatch` trigger for exactly that, since the first thing anyone does with a broken
schedule is run it themselves.

A run's job summary reports what it inserted, updated and rejected, per Source, straight from
each script's own console output. For each company Source, that output also names the raw
Sector labels that fell through to `other`, with counts, and how many Profiles stated no sector
at all — the evidence for growing `lib/ingest/sector.ts`'s own lookup table, read from the
summary rather than a fixture. A run that writes zero rows is a failure everywhere except
`ingest-news.yml` and `ingest-openings.yml`: every company-yielding Source and `ingest-events.yml` already exit non-zero
on an empty run (a rotted selector returns nothing and exits clean, which reads as "nothing new
today" at every layer above it unless the entry point itself refuses to call that success), but
News's own `newsRunFailed` (`lib/news/run.ts`) only trips when not one of its feeds could be
read. Until something is Kept there is nothing to match against, and a two-person startup can go a
month unreported after that, which is a quiet month and not a stale selector, so
`ingest-news.yml` does not treat zero articles as a failure. A feed that has changed shape is not
a quiet month either: it fails to parse, and is named in the job summary. `ingest-openings.yml`
is the same case for the same kind of reason: most companies link no job board at all, and
`openingsRunFailed` (`lib/ingest/openings-run.ts`) trips only when the run asked for boards and
every one of those requests failed. A failed run opens or comments on a GitHub issue titled "Ingest failure: `<source>`", so
a Source down for a week produces one issue to read rather than seven to ignore.

## The run that never happened

A failed run is reported by the paragraph above. A run that never happened is not: it produces
no run, no failure and no issue, and a silently dead scraper reads exactly like a quiet week.
GitHub's scheduler is best-effort by its own documentation: delayed under load, occasionally
dropped, and disabled outright after a period of repository inactivity, which would stop every
Source at once. So `ingest-freshness.yml` runs daily at 16:10 UTC and asks of every Source
whether it has completed successfully since its own previous scheduled occurrence, plus six
hours of grace for that scheduling delay (`SCHEDULE_GRACE_MS` in `lib/ingest/freshness.ts`). One
that has not gets an issue titled "Ingest Source has not run: `<source>`", saying when it last
succeeded and when it should have, commented on rather than duplicated while it is still late,
the same one-issue-per-Source convention a failed run uses.

Which Sources are checked, and how often each is expected to run, come from the workflow files
themselves: a Source is a workflow in `.github/workflows/` that calls `ingest-run.yml`, and its
cadence is its own `schedule.cron`, read by `lib/ingest/workflow-schedules.ts` and turned into
scheduled occurrences by a real cron parser. Add a Source with a cron and it is watched; change
a cron and the check follows it. Nothing about a schedule is written down twice.

The check is itself a scheduled workflow, so whatever would silence every Source would silence
it too, and it cannot detect its own absence. It is partly self-healing, because the question
is "has it succeeded since its last occurrence", a check that misses a day reports the same
Source the next day with the gap intact rather than reset, but closing that properly needs a
watcher that does not depend on GitHub's scheduler at all.

## Filling a missing team from the company's own site

Y Combinator is the only Source that states a team, so Company Profiles from the other Sources
have an empty Team tab. `ingest-team-pages.yml` runs daily at 10:40 UTC and fills that gap from
the company's own site. It is not a Source: it creates no Company Profile, it only updates one
whose `founders` is null, and it never touches one whose Source stated a team. See
docs/adr/0016. It runs in three steps:

```
ROLODECK_INGEST_DATABASE_URL=... npm run ingest:team-pages:gather
# a model writes one JSON answer per company into $TEAM_PAGES_DIR/answers/
ROLODECK_INGEST_DATABASE_URL=... npm run ingest:team-pages:apply
```

The gather step takes up to `TEAM_PAGE_CANDIDATES_PER_RUN` Profiles with a website and no
founders, never-read first and then oldest attempt. For each one it reads `robots.txt` before
anything else on that host, and obeys it. It then reads the homepage and at most two same-site
pages that look like a team page, never a link off the site, at one request a second per host.
The model step is `anthropics/claude-code-action` with the existing `CLAUDE_CODE_OAUTH_TOKEN`.
It holds no database credential and can neither run a shell nor fetch anything. Page text and
answers live under `$GITHUB_WORKSPACE/.team-pages` (not `/tmp`): Claude Code scopes Read/Glob/
Write to the working directory, and a path outside it produced stop-early runs with zero
answers (Ticket #533). The stop-early pattern is intermittent even at a fixed Claude Code
version and a single retry was not always enough (Ticket #548: it happened on both 21 and 22
Dec 2026, failing the run), so the workflow retries while a pass has written zero answer files,
up to 3 model passes in total, and stops as soon as any answer file exists. After every pass,
a logging step reads that pass's own execution output file and prints its reported `subtype`,
`is_error` and `num_turns`, plus the answer count at that point, labelled `pass=1`, `pass=2` or
`pass=3` — so a first pass that stopped early is still visible even after a retry wrote
answers. When a pass's answer count is zero, two more lines follow: one with only whether a
final reply was present, its character count, and fixed stop-reason signal names (for example
`no_files`, `path_denied`) matched by keyword; another with that pass's tool-call counts by
name (for example `Glob`, `Read`, `Write`), how many tool results were errors, and the final
reply's `stop_reason`, or `tool calls unavailable` when the file held no tool-call messages —
never the reply text, a tool's input or output, a prompt, a page, a company name or a profile
id. A pass whose execution file is missing or an unexpected shape logs "model result
unavailable" instead. See `lib/ingest/model-result.ts` and Tickets #493 / #533 / #548: the job
log otherwise shows only the model step's init message, with nothing to say why it stopped
when it did.

The apply step passes every answer through a strict schema and drops any person whose full
name the page text does not state verbatim. It writes what survives attributed `enriched`, and
records every attempt in `founders_sought_at` so a site is not read again for 30 days. A
candidate whose site was read but who got no answer from the model at all instead has its
`founders_unanswered_runs` bumped, and keeps being read again, until that streak reaches
`TEAM_PAGE_UNANSWERED_RUN_LIMIT` (3) — which itself counts as the attempt, so a company whose
answer keeps failing is not reread forever.

The job summary gives the counts: candidates taken, skipped on `robots.txt`, pages not found,
companies whose page named nobody, people dropped for not appearing in the page, companies the
model wrote no answer for, and profiles updated. A run that updates nothing is a success,
because most early companies have no team page. A run fails, and opens an "Ingest failure:
team-pages" issue, when every candidate failed to fetch, or when more than half of the
candidates whose site was read got no answer from the model at all — sites `robots.txt`
refused or that could not be found count towards neither half of that fraction. It is not a
Source, so `ingest-freshness.yml` does not watch it.

## News

News is articles about the Company Profiles you Kept, read from the RSS feeds publishers offer
and shown on `/news`, grouped by company, newest first. It is gathered for the whole Catalogue,
so a company has its News waiting by the time anybody Keeps it.

```
ROLODECK_INGEST_DATABASE_URL=... npm run ingest:news
```

fetches every feed in `NEWS_FEEDS` (`lib/news/feeds.ts`) once (today, TechCrunch's two feeds and
SiliconANGLE's `/feed.xml`) and stores each article once in `news_articles`, matched or not. The
articles it had never read before are scored against **every** Company Profile in the Catalogue —
no swipe is consulted, per `docs/adr/0022` — with a `confidence` from `scoreNewsMatch` in
`lib/news/match.ts` for how sure it is that the article is about that company and not a namesake.
A pair scoring above zero becomes a `news_items` row; the ones scoring zero are counted in the
run summary instead of stored. The page shows only items at or above `NEWS_DISPLAY_THRESHOLD` in
the same file; the rest stay stored, so the threshold can be retuned without fetching anything
again. Running it twice adds no rows: articles are keyed on `url`, attributions on `(profile_id, url)`.

A Company Profile News has not seen before gets a first run of its own: it is scored against
every article already stored, and searched over the last `HISTORY_WINDOW_DAYS` (730) of Hacker
News through Algolia's search API (`lib/news/history-search.ts`), so News finds what has been
said about a company and not only what published today. See `docs/adr/0018`. Both halves
together are recorded in `news_profile_coverage`, so it is never searched for again — finding
nothing is a legitimate answer, not a reason to look daily. The searching is capped at
`HISTORY_SEARCHES_PER_RUN` Profiles a run, oldest-created first, and the summary says how many
are still waiting.

Every article a search finds is stored in `news_articles` too, whatever it scored, carrying the
Company Profile it was searched for in `searched_for_profile_id` — so nothing ever scores it
against another company, which is `docs/adr/0018`'s rule and the condition on which it is stored
at all. A hit from the `site` query, whose host is the company's own domain, is judged by
`isCompanyNews` in `lib/news/company-news.ts` rather than by the matcher alone: an announcement
is lifted to `NEWS_DISPLAY_THRESHOLD` and shown, and an essay, opinion piece or tutorial is
capped just below it, so it is stored and never on the page. And a Company Profile covered
before that rule existed gets its `site` query run once more, on whatever cap the first searches
leave, recorded in `news_profile_site_recovery`. See `docs/adr/0024`.

Each feed is parsed through a Zod schema keyed by RSS's own element names, offline and tested
against its capture in `db/fixtures/`, so a feed that changes shape is rejected naming the feed
and the element, and one bad item costs that item. Requests go through
`lib/news/feed-fetch.ts` at one a second per host, with the same `User-Agent` as the other
Sources. The run prints each feed's outcome by name, how many feed articles cleared the
threshold against more than one Company Profile — a matcher misfiring at Catalogue scale shows
up there — and exits non-zero only if every feed failed, or if it had searches to run and every
one of them failed. No key is needed. See `docs/adr/0010`, `docs/adr/0022`, and `docs/adr/0015`,
which records what reading feeds rather than searching costs in coverage. Adding a feed is one
entry in `NEWS_FEEDS` with its `robots.txt` position and terms of use, and a capture in
`db/fixtures/`. Like every Source's script, this is on demand and not part of `npm test` or CI.
For SiliconANGLE, see Ticket #535.

## Open roles

An **Open role** is a posting a company's own job board lists as open, or a posting in the
monthly Hacker News "Who is hiring?" thread. Two Sources fill it:

| Source      | Workflow               | Cadence                 | What it reads                                                   |
| ----------- | ---------------------- | ----------------------- | --------------------------------------------------------------- |
| `openings`  | `ingest-openings.yml`  | daily, 09:50 UTC        | the Ashby, Greenhouse or Lever board a company's own site links |
| `hn-hiring` | `ingest-hn-hiring.yml` | monthly, 09:20 UTC, 2nd | the latest "Ask HN: Who is hiring?" thread, through Algolia     |

`ingest-openings.yml` runs daily at 09:50 UTC, after every Source that could add a company to
read a board for, and fills `job_boards` and `job_postings`. The Roles tab and the Hiring badge
show both Sources' postings without knowing the difference, because both are `job_postings` rows.
See `docs/adr/0029`, and `docs/adr/0037` for the second Source.

```
ROLODECK_INGEST_DATABASE_URL=... npm run ingest:openings
```

It takes up to `OPENINGS_PER_RUN` (300) Company Profiles with a website a run, never-checked
first and then oldest check first, Retired Sources left out. A Profile whose board is already
known costs one request to that board. One whose board is not known has its own site read
through `createTeamSiteClient` — the same client the team-page enrichment uses, so `robots.txt`
is fetched per origin and obeyed, only the company's own site is read, and it is one page a
second per host: its homepage, and failing that at most one same-site page whose path matches
`/(careers|jobs|join|join-us|work-with-us)\b/i`.

**A board is found from a link on the company's own page or not at all.** No board name is ever
built from a company's name, slug or domain: a guessed board that belongs to a namesake answers
200 with somebody else's postings, which is worse than no answer. `jobBoardFromHtml` in
`lib/ingest/job-board.ts` recognises five link shapes — `jobs.ashbyhq.com/<board>`,
`boards.greenhouse.io/<board>`, `job-boards.greenhouse.io/<board>`,
`boards.greenhouse.io/embed/job_board?for=<board>` and `jobs.lever.co/<board>` — and the first
in document order wins. A company whose site links no board is recorded in
`profiles.board_sought_at` and looked at again on a later run.

### The three endpoints

Each is documented, unauthenticated and JSON, read by `lib/ingest/job-board-fetch.ts` at one
request a second per host with the same `User-Agent` the other Sources send. `robots.txt`
positions were read by hand on 2026-11-30, as for every other hand-chosen host here:

| Provider   | Endpoint                                                      | Documentation                                              | `robots.txt`                                                              |
| ---------- | ------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| Ashby      | `GET https://api.ashbyhq.com/posting-api/job-board/<board>`   | https://developers.ashbyhq.com/docs/public-job-posting-api | none served (401), which RFC 9309 2.3.1.3 reads as allowing everything    |
| Greenhouse | `GET https://boards-api.greenhouse.io/v1/boards/<board>/jobs` | https://developers.greenhouse.io/job-board.html            | disallows `/embed/` only; the path read here is `/v1/boards/<board>/jobs` |
| Lever      | `GET https://api.lever.co/v0/postings/<board>?mode=json`      | https://github.com/lever/postings-api                      | `Allow: /` with `Crawl-delay: 1`, which one request a second obeys        |

`lib/ingest/job-postings.ts` parses each through Zod, offline, and maps it onto one shape:
Ashby keeps jobs with `isListed: true` and maps `employmentType`; Greenhouse states no
employment type at all, so every posting of its is `unknown`; Lever's `categories.commitment` is
free text, matched against the type names and `unknown` where it names none. `is_internship` is
true when the type is `internship` or the title matches `/\b(intern|internship|co-?op)\b/i` —
Sentry publishes its summer internship as `FullTime`, which is the case that rule exists for —
and `is_bay_area` is `isBayArea` from `lib/location/bay-area.ts` on the location text, the same
function the Deck ranks a Company Profile's own location with.

Fixtures are whole board responses, captured with `curl` from the URL in each one's
`.meta.json` and committed byte-for-byte, from three boards each company's own site links:

```
curl https://api.ashbyhq.com/posting-api/job-board/sentry -o db/fixtures/job-board-ashby-sentry.json
curl https://boards-api.greenhouse.io/v1/boards/netlify/jobs -o db/fixtures/job-board-greenhouse-netlify.json
curl "https://api.lever.co/v0/postings/wealthfront?mode=json" -o db/fixtures/job-board-lever-wealthfront.json
```

### What one check writes

`recordBoardCheck` in `db/openings.ts` is the one write path, and does three things in one
transaction: it upserts every listed posting on `(provider, external_id)`, clearing `closed_at`
so a role pulled and re-posted is the row it already was; it sets `closed_at` on that Company
Profile's postings the board no longer lists; and it sets `job_boards.checked_at`. A board
answering 404 sets `status = 'gone'` and closes all of its postings, and the next run reads that
company's site again, so a company that changed ATS is found rather than asked for a dead board
forever.

**A posting is never deleted**, which is why `rolodeck_ingest` gains no `DELETE` on either
table — see "Ingest's credential" above.

The job summary gives the counts by name: `no_link`, `robots_refused`, `board_gone`,
`boards_read`, `postings_open`, `postings_closed` and `internships_open`, plus every rejection
naming the field that stopped it. A run that stores nothing is a success: most companies link no
board, and a five-person company with nothing open is a legitimate answer. The run exits
non-zero only when it asked for boards and every one of those requests failed.

### The monthly Hacker News thread

Most companies link no board at all — 7 of 80 measured — so `docs/adr/0037` adds a second Source
for the same question. Once a month Hacker News runs "Ask HN: Who is hiring?", where a company
writes in its own words that it is hiring.

```
ROLODECK_INGEST_DATABASE_URL=... npm run ingest:hn-hiring
```

**Two requests a run**, both to `hn.algolia.com`, through `lib/ingest/hn-hiring-fetch.ts` at one
request a second with the same `User-Agent` the other Sources send. The API is public and takes
no key, and `hn.algolia.com/robots.txt` returns 404, which RFC 9309 2.3.1.3 reads as allowing
everything — read by hand on 2026-12-18, and already relied on by News's history search
(`docs/adr/0018`) and Launch HN (`docs/adr/0023`).

1. `search_by_date?tags=story,author_whoishiring&hitsPerPage=8` lists the monthly threads. The
   latest "Who is hiring?" is the newest hit whose title matches `/^Ask HN: Who is hiring\? \(/`
   and whose author is `whoishiring`. **"Who wants to be hired?" is never picked**: it is posted
   the same minute from the same account, and the title is the only thing that separates them.
   A response with no such hit fails the run, naming the query.
2. `items/<thread id>` returns the whole thread. Only top-level comments — a child whose
   `parent_id` is the thread's own id — are postings, and each one's visible text has its first
   line split on `|`.

Each posting yields the company name (the first field, a trailing `(Series B)` dropped), the role
(the field that names a job, or the whole first line after the company where none does), the
location text (the fields that are none of the company, the role or a work-mode token —
`REMOTE`, `ONSITE`, `ON-SITE`, `HYBRID` — verbatim), the posting's own
`news.ycombinator.com/item?id=<comment id>` permalink, and the comment's `created_at`. A first
field that is an edit notice, a sentence, or has no letters in it is a rejection naming the
comment id; 19 of December 2026's 234 top-level comments were, and 215 read as a posting.

**A posting is attached to a Company Profile the Catalogue already holds, or it is counted and
dropped — it never creates one.** The rule is `docs/adr/0028`'s: a host the posting links equals
the Profile's `website_host`, or the company name key equals its `name_key` with nothing
contradicting it. A posting that links one host while a name-matched Profile states another is
counted as a website mismatch and stored nowhere, which is the "Camber" case that ADR exists for.
An applicant tracking system, a form or Hacker News itself is not a host that identifies anybody,
so those are dropped before any of this (`APPLICATION_HOSTS`), on top of the platform hosts
`identifyingHost` already drops.

What is written is a `job_postings` row keyed on `(hacker-news, <comment id>)` and **no
`job_boards` row at all**: the thread is nobody's board. A posting an earlier month's thread
carried and the latest does not is closed by setting `closed_at`, never deleted, so
`rolodeck_ingest` gains no privilege — migration `0030_hacker_news_hiring` widens two check
constraints and nothing else.

Fixtures are the two responses, captured with `curl` from the URL in each one's `.meta.json` and
committed byte-for-byte:

```
curl "https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=8" -o db/fixtures/hn-who-is-hiring-search.json
curl https://hn.algolia.com/api/v1/items/50716606 -o db/fixtures/hn-who-is-hiring-december-2026.json
```

The job summary gives the counts by name: `postings_read`, `postings_attached`,
`attached_by_website`, `website_mismatches`, `postings_matching_nothing`, `postings_open`,
`postings_closed` and `internships_open`, plus every rejection naming its comment id. A run that
attaches nothing is a success — most of the thread is companies the Catalogue does not hold. The
run exits non-zero when the search lists no thread, when the thread's response has changed shape,
or when the thread yields no postings at all.

`is_bay_area` is derived by `isBayArea` on the location text, the same function every other
surface uses, and that undercounts here, because free text has no field that is reliably
"City, ST" and the location text keeps every field that is not the company, the role or a
work-mode token. `docs/adr/0037` records that as the deliberate limit — one definition of the
Bay Area, improved for everybody or not at all — rather than fitting a second one to this
Source's prose.

## Company identity

A company is one entry in the Deck, the Watchlist, News and the Diary however many Sources found
it, and a namesake inherits nothing. Which rows are one company is `profiles.company_id`, written
by `assignCompanyIds` (`db/company-identity.ts`) after every ingest write and read by every
surface that collapses Siblings. The rules themselves are pure, in
`lib/ingest/company-identity.ts`, and applied in this order:

1. **A platform host is not an identity.** A `website_host` on `NON_COMPANY_HOSTS` — `pear.vc`,
   `speedrun.a16z.com`, `afore.vc`, `ycombinator.com`, `linkedin.com`, `x.com`, `github.com`, a
   `*.vercel.app`, a `*.notion.site` and the rest of that list — is read as no host at all. A
   Source linking its own directory page states nothing about which company a row is.
2. **The same website host and compatible names are the same company.** Two names are compatible
   when their reduced forms are equal or one is a prefix of the other, where the reduced form is
   `name_key` without spaces, punctuation or a trailing `ai`, `labs`, `inc`, `hq`, `co` or
   `technologies`. So YC's "Cambio" and Pear's "Cambio AI" at `cambio.ai` are one company, and so
   are "ProhostAI" and "Prohost AI" at `prohost.ai`.
3. **The same website host and incompatible names are not.** Pear's "Fieldbook" carries
   `flexport.com` because Flexport acquired it, and so does YC's "Flexport". Left apart, and
   reported as a probable pair with the reason `same-host-different-name`.
4. **Two different hosts are never the same company**, whatever the names say: YC's "Camber"
   (`camber.health`) and Pear's "Camber" (`cambercloud.com`) are two companies. This holds of a
   whole company and not just of a pair of rows, so a third "Camber" stating no website cannot be
   joined to each of them in turn and make them one: a row the name matches at two different hosts
   joins neither, and the pairs are reported as `same-name-ambiguous-host`. Two rows that both
   state no website still join under rule 5.
5. **The same `name_key` with at most one host stated** is one company when the first
   comma-separated field of both locations is the same city, when the two share a Founder name, or
   when either location is null. Two stated cities that differ with no Founder shared are left
   apart and reported as `same-name-different-city`.

Nothing fuzzier: no edit distance and no embeddings. Nothing is merged or deleted either — each
Source keeps its own row, its own provenance and its own idempotence on `(source, name_key)`. See
ADR 0028, which amends ADR 0024, and ADR 0008 for the write key.

`profiles.website_host` is a generated stored column: the host of `website`, lower-cased, with the
scheme, the path, the query, the fragment and a leading `www.` removed, and null when `website` is.

### The duplicates report

What the rules did to the live Catalogue, and the pairs they refused to decide:

```
ROLODECK_INGEST_DATABASE_URL=... npm run report:duplicates
ROLODECK_INGEST_DATABASE_URL=... npm run report:duplicates -- --json duplicates.json
```

It prints how many companies each rule joined (`host`, `name+city`, `name+founder`, `name-only`),
how many companies each pair of Sources both found, and every probable pair with both names, both
hosts, both Sources and the reason — `same-host-different-name`, `same-name-different-city` or
`same-name-ambiguous-host`. `--json` writes the same report to a file; nothing else is
written anywhere. It connects as `rolodeck_ingest` and reads inside a transaction Postgres holds
read-only.

## Measuring profile duplicates

An older, narrower read-only script: how often one company appears under more than one Source.

```
ROLODECK_INGEST_DATABASE_URL=... npm run measure:profile-duplicates
```

Reports the count of Company Profiles that appear under more than one Source, their percentage of
the total, and the worst offenders: the companies appearing under the most Sources. Grouped by
`company_id` since ADR 0028 — two namesakes in two cities are two companies, and a company two
Sources spelled differently is one — so it is the same set of groups the Deck collapses. Never
writes to the database, only selects. `npm run report:duplicates` above is the fuller view.
