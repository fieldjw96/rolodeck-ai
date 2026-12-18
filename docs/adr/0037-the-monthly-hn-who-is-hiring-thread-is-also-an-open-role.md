---
status: accepted
amends: 0029
---

# The monthly HN "Who is hiring?" thread is also an Open role

docs/adr/0029 reads Open roles only from the Ashby, Greenhouse or Lever board a company's own
site links to, and measured the yield honestly: **7 of 80 companies link one**. So for roughly
nine companies in ten, the Roles tab answers a student's first question — "are they hiring?" —
with nothing, and will go on doing so however many more of the Catalogue's sites get read.

Once a month, Hacker News runs "Ask HN: Who is hiring?", where a company writes in its own words
that it is hiring and what for. December 2026's thread carried 234 top-level postings; research
on 30 November 2026 found 235 in the November thread, 36 of them Bay Area, 25 Bay Area and not
Y Combinator, and 23 mentioning interns. That is a statement by the company, published by the
company, which is the only kind of thing CONTEXT.md lets the Catalogue store — and it is
available for companies whose own sites link no board at all.

Jack approved reading it on 18 December 2026. **A posting in the latest monthly "Who is hiring?"
thread is an Open role**, stored in `job_postings` beside the board postings, under the terms
below.

## It is a Source of roles, never of companies

**A posting is attached to a Company Profile the Catalogue already holds, or it is counted and
dropped.** Nothing in this Source ever inserts a `profiles` row. Most of a thread — 214 of
December's 215 readable postings, against a Catalogue holding one of its companies — matches
nothing, and that is the expected answer rather than a failure.

The reason is the quality of the input. A posting's first line is free text a stranger typed in
no fixed order: `Simple Analytics | DevOps Engineer | REMOTE (worldwide…) | …`,
`Shepherd (Series B) | ONSITE | San Francisco, CA`, `Technical Sales Manager` with the company
on the second line, and `UPDATE (Nov 13): …` for an edit notice. Reading that well enough to
say "this company we already hold says it is hiring" is a different problem from reading it well
enough to found a company record on, with a name, a sector, a stage and a website. docs/adr/0002
says real scraped data, never invented; a company founded on a parsed headline would be
invented.

So the matching rule is docs/adr/0028's identity rule and nothing beyond it:

- **by website**, where a host the posting links equals the Profile's `website_host`. The strong
  rule, immune to a namesake.
- **by name**, where the posting's company name key equals the Profile's `name_key` and nothing
  contradicts it — the posting links no identifying host, or the Profile states none.

A posting that links one host while a name-matched Profile states another is **not** attached and
is counted as a website mismatch. That is the "Camber" case docs/adr/0028 exists for, arriving
through a new door: `camber.health` in New York and `cambercloud.com` are one `name_key` and two
companies, and a name-only match would hang somebody else's roles on a company's card. Counted
rather than listed, as `matchHostsToProfiles` counts the same near miss for an Event's hosts: it
measures how often a namesake nearly became an Open role.

A posting's links are reduced to a host by `identifyingHost`, so docs/adr/0028's rule 1 — a
platform host is not an identity — holds here too, with one addition this Source needs:
`APPLICATION_HOSTS` in `lib/ingest/hn-hiring.ts` drops an applicant tracking system, a form, a
chat invite and Hacker News itself. A posting linking only `boards.greenhouse.io/acme` says where
to apply, not who is hiring, and reading it as a website would make a website mismatch out of
every company whose only link is its own board.

## No board row, and what that costs

**No `job_boards` row is ever written for this Source.** The thread is not one company's board:
there is nothing for `job_boards.board` to hold, no endpoint to re-check, and inventing a
sentinel board would be the guessing docs/adr/0029 exists to forbid. `job_boards.provider` stays
typed to the three linked boards in TypeScript, and `LINKED_BOARD_PROVIDERS` in
`db/opening-input.ts` is now the type every function that asks "which board do I fetch" takes, so
a provider that is not a board cannot leave `boardApiUrl` or `parseJobBoard` with a case it has
no answer for.

The visible cost is the Roles tab's two empty states, which `readHasJobBoard` tells apart by
asking whether a `job_boards` row exists. A company with an HN posting and no board still reads
as "links no board", which is true. A company whose posting is stored shows its roles either way,
because `readOpenRoles` reads `job_postings` and does not consult `job_boards` at all.

## Closed, not deleted, and keyed on the comment

A posting's identity is **the comment it is**: `external_id` is the Hacker News comment id, under
the `hacker-news` provider, on the `(provider, external_id)` index docs/adr/0029 already made
global. Re-reading the same thread — which the monthly run does, since the thread is posted in
the first days of a month and read on the 2nd — writes no new row.

**A posting of an earlier month's thread that the latest thread does not list is closed by
setting `closed_at`**, exactly as docs/adr/0029 requires, and never deleted. So the Catalogue can
still say a company was hiring in November, and **`rolodeck_ingest` gains no privilege at all**:
it already holds `SELECT`, `INSERT` and `UPDATE`-by-column on `job_postings` from migration
`0021_open_roles`, the one delete right it holds anywhere is still `event_attendances`', and
`db/testing/ingest-role-check.sql` is unchanged. Migration `0029_hacker_news_hiring` widens two
check constraints and does nothing else.

The close is scoped to this provider and to nothing else. Not to a Company Profile, the way
`recordBoardCheck`'s is: the unit read here is the thread, not one company's board, so a company
that posted in November and not in December is closed by December's run without its Profile being
looked at. And never across providers: a company's Ashby board and its HN posting are two Sources
saying two things, and reading one must not close the other's rows.

## What the free text is read as

One line of it, and only the first. `title` is the role field, or the whole of the first line
after the company where no field names a role; `location` is the fields that are none of the
company, the role, a work mode, an employment type, a bare link or a pay band, kept verbatim;
`employment_type` is `unknown` unless the line states one of `EMPLOYMENT_TYPES`; `is_internship`
and `is_bay_area` are derived inside `jobPostingInputSchema` by the same two rules every board
posting is derived by, so there is one answer in this codebase to each.

**`is_bay_area` is the known weak point, and is left weak on purpose.** `isBayArea` reads the
city as everything before the first comma, which is right for a board that states
"San Francisco, California" and gets only so far with "San Francisco (Onsite) | Visa
sponsorship". Of December's 215 postings, 32 name a Bay Area place and 16 are tagged. Dropping
the pay band, the link and the employment type from the location text is what lifts it to 16
rather than 2; a second definition of "is this the Bay Area", fitted to this Source's prose,
would be worse than an undercount, because the Deck, the Watchlist badge and the Company Profile
would then disagree about the product's central claim. The undercount is visible in the run's own
output and can be improved by widening `isBayArea` for everybody, which is the only place it
should be improved.

A comment whose first field is not a company name — an edit notice, a sentence, a field with no
letters in it — is a rejection naming the comment id, and 19 of December's 234 were. A thread
that yields no postings at all fails the run, as does a search listing no thread and a response
whose shape has changed: this Source has one input and reads it once a month, so there is no
quiet week for a rotted parser to hide in.

## The requests

Two a run, to a host this repo already reads. `search_by_date?tags=story,author_whoishiring`
finds the latest thread — the newest hit whose title matches `/^Ask HN: Who is hiring\? \(/`,
which is the only thing separating it from the "Who wants to be hired?" thread posted the same
minute from the same account — and `items/<id>` returns the whole thread in one response.

`hn.algolia.com/robots.txt` returns 404, which RFC 9309 2.3.1.3 reads as allowing everything, and
the API is public and takes no key. Both were already relied on by News's search of Hacker News
history (docs/adr/0018) and by Launch HN (docs/adr/0023); re-checked by hand on 2026-12-18. The
fetching is `lib/ingest/hn-hiring-fetch.ts`, at one request a second with the same honest
`User-Agent` every other Source sends, and `ROLODECK_INGEST_DATABASE_URL` is still the one
database credential in Actions — this adds no second one.

## What this does not decide

- **"Who wants to be hired?"**, the other monthly thread. Those are job seekers, not companies,
  and nothing in this product is about them.
- **Following a link in a posting.** A posting's hosts are read off its `href`s and compared;
  none of them is requested.
- **The poster.** No Hacker News username, and no other personal data from a posting, is stored.
- **A second free-text hiring source.** This one is read because Jack approved this thread, and a
  different one needs its own decision.
- **Creating a Company Profile from a posting**, which is the whole of the first section above and
  is not a thing a later Ticket should quietly reconsider without amending this.
