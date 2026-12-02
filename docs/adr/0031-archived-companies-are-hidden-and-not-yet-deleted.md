---
status: accepted
amends: 0025
---

# Archived companies are hidden from the app and not yet deleted

The Catalogue holds companies that should not be in it. Two kinds, and both were created by
decisions already taken rather than by anything going wrong:

- **Retired-Source-only companies.** ADR 0025 took `sec-form-d` and `show-hn` out of the Deck on
  2026-11-30 and deliberately left their 1,046 rows in place, visible on any Watchlist that had
  Kept them. It rejected a per-row flag column in so many words.
- **Companies a live Source states have exited.** Ticket #387 and Ticket #389 made every live
  Source reject an entry its own page marks Acquired, Public, Inactive or `exited`, so no new one
  is written. Neither Ticket touched the rows already stored from runs before that, and nothing
  re-reads them: a company YC listed as Active in October and lists as Acquired now is still in
  the Catalogue, described as it was in October.

On 1 December 2026 Jack approved cleaning both up: "via a migration in a merged PR, with an
ADR. Phase 1 archives; Users' Keeps, News links and Attendances are not deleted. Phase 2 is the
hard delete, not before 14 days after this deploys."

So a Company Profile gains an **Archived** marker: hidden from every signed-in read, and not
deleted. CONTEXT.md carries the term.

## Two phases, and this is the first

**Phase 1, this Ticket.** Two nullable columns on `profiles`, `archived_at` and
`archived_reason`, set by migration `0023_archive_companies` over the retired-Source rows and by
ingest thereafter for a stated exit. Every row stays. Every User's Keeps and Passes stay, every
News Attribution stays, every Attendance stays. Nothing is deleted anywhere.

**Phase 2, a later Ticket.** A hard delete, by a later migration, **not before 14 days after
phase 1 deploys**, with the cascade written out. Eight foreign keys cascade from `profiles.id`:
`swipes.profile_id`, `news_items.profile_id`, `news_articles.searched_for_profile_id`,
`news_profile_coverage.profile_id`, `news_profile_site_recovery.profile_id`,
`event_attendances.profile_id`, `job_boards.profile_id` and `job_postings.profile_id`. So
deleting a Company Profile deletes a reader's judgement about that company, and — through the
third of those, the least obvious of them — every article a history search stored _for_ it,
whoever else those articles turn out to be about.

This ADR **permits** that migration and does not perform it. Its Ticket stays `status:draft`
until the fourteen days are up, and it will need the cascade stated in its own terms and Jack's
word that the fortnight has passed with nothing missed.

The fortnight is what the marker buys. A hidden row is recoverable by one `update`; a deleted
one is recoverable only by re-scraping a Source that no longer runs, and a deleted Keep is not
recoverable at all.

## What Archived means on each surface

Hidden from the Deck, the Watchlist, News, the Diary, the card's Events and Roles tabs, and every
company list a User can reach.
One predicate does it — `notArchived` in `db/archived.ts`, which is `archived_at is null` — and
it is the only place the rule is stated, for the reason `fromLiveSource` is the only place
retirement is stated.

**A Company Profile is archived; a Company is hidden when every Sibling of it is.** The two
follow from one clause rather than needing two: hiding every Archived row leaves a wholly
archived Company with no row to answer with, while a Company that still has a live Sibling keeps
that Sibling and therefore its record.

- **The Deck** (`readDeckPage`) applies it in the `dealable` subquery, **before** the
  `sibling_rank` window — the position ADR 0024 argues for and ADR 0025 reuses. A company whose
  Archived Sibling would have won the window is dealt under the live Sibling instead of
  vanishing with it. The coverage report's persona Deck applies it at the same point, and
  `db/coverage.test.ts`'s parity test is what holds the two together.
- **The Watchlist** (`readKeptProfiles`) re-points the Keep. `keptSiblingRank` picks the row the
  Keep was recorded against where that row is not archived, and otherwise the newest Sibling
  that is not. So a Keep on an Archived lone company leaves the Watchlist, a Keep on a company
  that still has a live Sibling stays and is shown **under that live row**, and the swipe itself
  is untouched in either case. This is the one point on which this ADR contradicts ADR 0025,
  which said "a Kept retired row stays on the Watchlist".
- **News.** `readCatalogueCompaniesForNews` does not queue an Archived company, so no feed
  score, history search or site search is spent on one. `readNews` and `readNewsForProfile` name
  the company by the same re-pointed row the Watchlist shows, and leave out the Attributions of
  an Archived Company Profile. **The Attributions themselves are not deleted**: they are the
  same `news_items` rows the matcher scored, and un-archiving the row shows them again. This
  narrows ADR 0025's "the Attributions already recorded still show".
- **The Diary.** `readDiary`'s `keptAttendees` requires the **attending** Company Profile not to
  be archived while allowing the **swiped** one to be, which is why that subquery now reads
  `profiles` twice. So an Attendance whose attending companies are all archived marks no Event
  important and names no company, while a reader who Kept a company under the Sibling since
  archived still has the Event its live Sibling attends marked for them. An Event with no Kept
  attendee is still shown, as it always was: a Kept company's absence is never a reason an Event
  disappears. `readHostMatchProfiles` leaves Archived companies out, so no new Attendance is
  written against one — which ADR 0025 deliberately did not do for a Retired Source, on the
  argument that a reader who Kept it still had it on their Watchlist. That argument is what this
  ADR withdraws.
- **The card's own tabs**, which are reached by Profile id rather than by a list and so are the
  surfaces most easily missed. `readEventsForProfile` answers with no Events for an Archived
  Company Profile; `readOpenRoles` and `readHasJobBoard` answer with no roles and no board, and
  `GET /api/profiles/:id/roles` answers **404** for one — the answer it already gave for an id
  the Catalogue does not have, which is what hidden means here, rather than a 200 saying the
  company exists and its board lists nothing. Both pairs apply the clause to the **Archived
  Sibling** as well as to the requested row, so a live company's tab does not show the archived
  row's postings or Events; `readHiringSummary`'s "Hiring" badge leaves the same Sibling out, so
  the badge never promises roles the tab then hides. That costs a live company nothing it should
  show, because `readBoardCandidates` has never sought a board for a Retired Source's row and now
  seeks none for an Archived one, so no posting of a live company is owned by a row this hides.
  Neither tab is Keep-gated (ADR 0019), so neither is protected by the Watchlist's re-pointing
  the way `readNewsForProfile` is.
- **The ingest queues.** `selectTeamPageCandidates` and `selectOpeningsCandidates` skip an
  Archived row, by ADR 0025's own cost argument: a model reading a website and a request to
  somebody else's board both cost something, and a card no reader will see is not worth either.

## Exit status is still not a stored column

The coverage report's `growth_stage` row says exit status is not stored, and it is still right.
Ticket #389 rejects an exited company **at the parse boundary** and never writes it, so there is
no column saying "this company has exited" and this ADR adds none: `archived_reason` says the
app hides this row and why it was decided, which is a different fact.

**Stage `growth` is not an exit flag and must not be read as one.** It is a funding stage
(CONTEXT.md, ADR 0015), a company can be at it and very much trading, and the report labels it a
proxy precisely because it is not the thing.

So already-stored exits are found the only way they can be: **the next time a live Source is
ingested.** When a parser rejects an entry because the Source states an exit, the rejection
carries the name that Source stated (`IngestRejection.exited`), and
`archiveExitedCompanies` archives the Company already stored under `(source, name_key)` — every
Sibling of it, since an exit is a fact about the company — with `archived_reason =
'source-stated-exit'`. It **inserts nothing**: a brand-new exited entry is still only a
rejection, which is #389's rule unchanged.

Four Sources reject on an exit token today and so carry the name: YC's `ycdc_status`, Pear's
`.stages-area`, Afore's acquire tag and visible `ipo` stage, and AngelPad's `exited` filter
token. Speedrun has no exit token to reject on, so there is nothing for it to carry.

**A company that has vanished from its Source's page entirely cannot be found this way, and is
left alone.** Absence is not a statement: a page that has stopped listing a company has not said
it exited, and a Source that changed shape would otherwise archive its whole portfolio. If that
population turns out to matter it is a measurement Ticket of its own.

No Source is fetched by the migration. Archiving the stated exits is the scheduled runs' work,
and it happens at their own cadence rather than at deploy time.

## The backfill is one statement, and that is not a simplification

The rule has two halves — a wholly retired Company is archived entirely, and a Company with a
live Sibling loses only the retired attribution — and both say the same thing about any one row:
archive it when its own `source` is retired, never when it is not. In the first case every row
in the group is retired, so "every row in the group" and "the retired rows in the group" are the
same rows. So:

```sql
UPDATE "profiles"
   SET archived_at = now(), archived_reason = 'retired-source'
 WHERE source IN ('sec-form-d', 'show-hn') AND archived_at IS NULL;
```

The grouping rule is real and it lives on the read side, where `notArchived` and
`keptSiblingRank` are what make a wholly archived Company disappear and a half-archived one keep
its record. `db/archive-migration.test.ts` covers the group cases against a scratch database
anyway, because what is obvious about this statement today is exactly what a later edit could
get wrong.

Idempotent by `archived_at is null`: a second run archives nothing and moves no `archived_at`,
and a row archived for another reason later keeps the reason it has. The two slugs are written
out because SQL cannot import TypeScript; they are `RETIRED_SOURCES` in `db/retired-sources.ts`,
and the migration test asserts the two lists agree so that retiring a third Source cannot
silently change what an applied migration is read as having done.

## The grant

`rolodeck_ingest` gains **`UPDATE` on `profiles.archived_at` and `profiles.archived_reason`, and
nothing else.** A column grant by name, because 0009 revoked that table's table-wide `UPDATE`
and every column added since has needed naming — `start_time` in 0020, `board_sought_at` in
0021, `company_id` in 0022.

It gains **no `DELETE`**: not on `profiles`, not on `swipes`, `news_items`, `news_articles`,
`event_attendances` or `companies`. That is the point of archiving rather than deleting, and it
is asserted three times over — in the migration's own closing self-check, in
`db/testing/ingest-role-check.sql`, and in `db/ingest-role.test.ts`. Widening the role any
further needs another ADR, exactly as ADR 0013 says.

**The backfill itself runs as `postgres`, in the migration, through the existing deploy path**
(ADR 0014): `MIGRATION_DATABASE_URL`, in the `production` environment, on merge to `main`.
`rolodeck_ingest` could not have run it — it is one `UPDATE` over a thousand rows and the role's
new grant would allow it, but a one-off backfill belongs in the migration that creates the
columns, where it is reviewed with them and applied exactly once.

`archived_reason` is held to the closed list by a check constraint that also holds it null
exactly when `archived_at` is null, so neither "archived for no stated reason" nor "a reason on a
row that is not archived" is representable — including for the ingest role, which bypasses RLS
on this table but not a check constraint.

## Considered Options

**Delete the rows now.** Rejected, and it is the thing phase 2 will do under conditions this
phase exists to create. `swipes.profile_id` cascades, so deleting the 1,046 retired rows would
delete every Keep and Pass recorded against them, and Jack has Kept companies from both Sources.
A delete is also unreviewable after the fact: the rows are the record of what EDGAR and Algolia
actually said, and nothing re-scrapes a Source that no longer runs. Fourteen days of the app
behaving as if they were gone is what makes deleting them a decision rather than a hope.

**Leave the retired rows on the Watchlist, as ADR 0025 did.** Rejected, because the argument has
changed rather than because that ADR was wrong. ADR 0025 was about what the _Deck_ deals, and
leaving a Kept row on a Watchlist cost nothing then. This is about a cleanup Jack has asked for:
the rows are to go, and a company that is going to be deleted in a fortnight should not be a
card a reader is still working from today. The Keep itself is kept, which is the part that was
load-bearing in ADR 0025's reasoning.

**Infer exits from Stage `growth`.** Rejected. `growth` is a funding stage, not an exit, and the
Catalogue holds companies at it that are trading independently. It would archive those and still
miss every acquired seed-stage company, which is most of them. The only thing that may archive a
company for an exit is its own Source's stated exit token.

**A column, as ADR 0025 rejected one.** That ADR rejected `retired` or `dealable` for a reason
that holds: retirement is a fact about a whole Source, so a per-row column would store 1,046
copies of one fact. `archived_at` is not that column. It records a per-company decision —
_this_ company should not be in the Catalogue — which is exactly the judgement ADR 0025 said a
column would wrongly invite, and which Jack has now made. The two reasons in `ARCHIVED_REASONS`
are the two ways that judgement was reached, and `fromLiveSource` stays, unchanged, as the
Source-level fact.

## Consequences

About 1,046 Company Profiles stop appearing anywhere in the app, where before they were absent
from the Deck and present on any Watchlist that had Kept them. A reader who had Kept a lone Show
HN or Form D company sees it leave their Watchlist, with its News and its Events; one who had
Kept a company a live Source also found sees it stay, under that Source's row. No swipe is
deleted either way, so Undoing phase 1 — one `update profiles set archived_at = null,
archived_reason = null` — restores every Watchlist exactly as it was.

The coverage report gains `archived`, `archived_companies` and both broken down by reason, so the
size of what is hidden is a number in the report rather than something to go and count. Every
other count in Catalogue health still counts the whole Catalogue, Archived rows included, for the
reason ADR 0025 gives: a report that hid them would stop saying how much of the Catalogue is not
shown.

`db/migrations/` is a code-owner path, and ADR 0017 makes that advisory. This Ticket's pull
request says so.
