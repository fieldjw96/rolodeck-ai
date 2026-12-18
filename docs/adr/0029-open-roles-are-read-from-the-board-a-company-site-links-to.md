---
status: accepted
amended-by: 0037
---

# Open roles are read from the board a company's own site links to

A student's first question about a startup is "are they hiring?". Second-years want full-time
roles and first-years want internships, and a team hiring full-time is worth approaching either
way — Jack: "even if it's just for full time hires … it's still good for us 1st years looking
for internships to see which startups are actively hiring." The Catalogue could not answer that
at all.

Ashby, Greenhouse and Lever each publish a documented, unauthenticated JSON list of one
company's open postings, and many startups link theirs from their own site. So the Catalogue
gains **Open roles**: one posting a company's board lists as open, stored with its title,
location, type, link and date, and tagged where it is an internship. CONTEXT.md carries the
term.

## A board is found from a link, never from a name

**A board is read only where the company's own site links it.** No board name is ever built
from a company's name, its slug or its domain. `jobBoardFromHtml` in `lib/ingest/job-board.ts`
takes a page's HTML and answers with the first board link in it or with null, and there is no
other way into `boardApiUrl`.

Two reasons, one measured and one about identity.

Measured on 2026-11-30, over the active Bay Area Y Combinator companies in the Catalogue:

- **guessing board names from YC slugs found a board for 25 of 149 companies** — Ashby 17,
  Greenhouse 7, Lever 1;
- **reading homepage and careers-page links found an exact board for 7 of 80**, plus 6 more
  linking Y Combinator's own jobs pages, which are a separate Ticket's.

So guessing looks like the better yield, and is not. **Name equality cannot rule out a
namesake.** `jobs.lever.co/apollo` is some Apollo's board; nothing says it is the Apollo on the
card, and a wrong board does not fail — it answers 200 with somebody else's postings, which the
Catalogue would then show under this company's name. A link on a company's own careers page is
that company stating which board is theirs. There is no measurement that makes a guess into a
statement, which is ADR 0002's rule applied to one more field: real data, never invented.

The yield is low and that is the honest answer to the question. 7 of 80 companies linking a
board is 7 companies a student can act on, and `profiles.board_sought_at` means the other 73
are looked at again as they add one.

What is read, per company and per run: `robots.txt`, the homepage, and at most one same-site
page whose path matches `/(careers|jobs|join|join-us|work-with-us)\b/i`. All three through
`createTeamSiteClient`, which obeys `robots.txt`, refuses a redirect off the company's own site
and asks for one page a second per host — the client ADR 0016 already built for reading a
company's site, reused rather than copied.

## Both tables are Catalogue

`job_boards` and `job_postings` are Catalogue tables under ADR 0019: **no `owner_id`, the same
rows for every User**, readable by any signed-in User through a `select` policy to
`authenticated` `using (true)`, and writable by `rolodeck_ingest` alone.

They are on the Catalogue side of ADR 0019's line deliberately, not by default. Which roles a
company has open is a fact about the company, gathered once and read by everybody, exactly as
News and Events are. Nothing about a posting is personal: a User's interest in one would be a
swipe, which is the private half and is a separate Ticket's question if it ever arises.

There is no Founder-facing surface here and there is not going to be one, per CLAUDE.md. A
company does not post a role to Rolodeck; Rolodeck reads what the company published elsewhere.

## A posting is closed, never deleted

**A posting the board no longer lists has `closed_at` set.** It is not deleted, and the row
keeps its `first_seen_at`, its title and its link.

Two things follow, and the second is the reason:

1. The Catalogue can still say a company was hiring last month, which is what makes "actively
   hiring" a trend rather than a snapshot — and a board that breaks for a day does not erase
   the history it was standing in for.
2. **`rolodeck_ingest` gains no `DELETE`.** Closing is an `UPDATE` of one column, so the one
   delete right that role holds anywhere is still `event_attendances`', and nothing about Open
   roles widens it. `db/testing/ingest-role-check.sql` and `db/ingest-role.test.ts` both refuse
   a role that holds `DELETE` or `TRUNCATE` on either new table.

A board answering 404 does the same thing to all of that company's postings at once, and sets
`job_boards.status = 'gone'`. The next run reads that company's site again rather than asking
the dead board a second time, because a board that has stopped answering is as likely to be a
company that changed ATS as one that stopped hiring.

A posting is keyed on `(provider, external_id)` globally rather than per Company Profile, which
is the board's own identifier and already unique to the board. Where Siblings share a board —
one company two Sources found, each Profile naming the same website — a posting belongs to
whichever of them checked it last, and `profile_id` moves rather than the row being duplicated.
Nothing is closed by that move, because a check closes only the postings of the Company Profile
it is checking. Which Sibling holds it is the question the Watchlist and the News page already
answer by collapsing Siblings on read (ADR 0024), and the UI Ticket answers it the same way.

## The grants, amending ADR 0013

ADR 0013 scoped `rolodeck_ingest` to four tables and ADR 0022 and ADR 0024 widened it to seven.
This amends that list to **nine**: `job_boards` and `job_postings` join it, on the terms
`0009_ingest_update_columns` set for the others — `SELECT`, `INSERT`, and `UPDATE` by column so
a row's identity cannot be rewritten. Migration `0021_open_roles` makes them:

- `GRANT SELECT, INSERT ON job_boards`, and `UPDATE` on `provider`, `board`, `board_url`,
  `checked_at` and `status` — not `profile_id`, which is that table's whole key;
- `GRANT SELECT, INSERT ON job_postings`, and `UPDATE` on `profile_id`, `title`, `location`,
  `employment_type`, `is_internship`, `is_bay_area`, `url`, `posted_at` and `closed_at` — not
  `id`, not the `(provider, external_id)` pair the write path is idempotent on, and not
  `first_seen_at`;
- `GRANT UPDATE (board_sought_at) ON profiles`, a column needing to be named for the reason
  `events.start_time` needed naming in `0020`.

Nothing else changes. `ROLODECK_INGEST_DATABASE_URL` is still the one database credential
GitHub Actions may hold, and this adds no second one: `.github/workflows/ingest-openings.yml`
passes that secret to `ingest-run.yml` and names no other.

## `profiles.board_sought_at`

A company whose site links no board has no `job_boards` row to write — `provider` and `board`
are `NOT NULL` and `provider` is a closed list, and inventing a sentinel board would be the
guessing this ADR exists to forbid. Without somewhere else to record that its site was read,
"never checked" would stay true of it for good, and `selectOpeningsCandidates`, which takes
never-checked companies first, would hand every run the same 300 companies forever.

So the Open roles run records a site read on the Company Profile itself, in
`board_sought_at`, exactly as the team-page enrichment records a site read in
`founders_sought_at` (ADR 0016) and for exactly that reason: to tell "never looked" from
"looked, and found nothing". The queue orders by `coalesce(job_boards.checked_at,
profiles.board_sought_at)`, nulls first — the two halves of one question, which is when this
company's Open roles were last looked at.

It is not a Profile field and carries no Provenance, like `created_at` and
`founders_sought_at`: it says what ingest did, not what the company is. The Deck neither reads
nor shows it.

## Amended: the monthly Hacker News thread is also an Open role

docs/adr/0037 amends this one on a single point. The first sentence of this ADR — that an Open
role is read from the board a company's own site links to — is no longer the whole of it: **a
posting in the monthly Hacker News "Ask HN: Who is hiring?" thread is an Open role too**,
attached only to a Company Profile it matches under docs/adr/0028, never used to create one, and
written with no `job_boards` row at all. Everything else here is untouched: the tables, the
grants, the closed-not-deleted rule and the `(provider, external_id)` key all hold exactly as
written. See docs/adr/0037 for the reasoning and for what that Source does not decide.

## What this does not decide

- **The UI.** Nothing renders an Open role yet; that is the Open roles UI Ticket, blocked by
  this one.
- **Other ATSs.** Workable and Rippling are out of scope, and Getro and Consider boards are out
  on their terms, which prohibit automated access.
- **Y Combinator's own `jobPostings`.** 6 of the 80 companies measured link YC's jobs pages
  rather than a board of their own. That is a separate Ticket, blocked by this one and by the
  YC Terms ADR.
- **Descriptions, compensation, application forms.** None is stored. Nothing here applies to
  anything.
