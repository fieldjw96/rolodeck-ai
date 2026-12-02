---
status: accepted
amended-by: 0031
---

# SEC Form D and Show HN are Retired Sources: kept in the Catalogue, and not dealt

**Amended by ADR 0031 on 1 December 2026.** Retiring the two Sources is unchanged: the pipeline
still does not run them, `fromLiveSource` is still how every query leaves their rows out, and
`RETIRED_SOURCES` is still the only place either slug is listed as retired. What changed is what
happens to the rows this ADR left in place. Jack approved a cleanup, so every one of them now
carries an **Archived** marker and is hidden from the whole app rather than only from the Deck.
Three statements below are superseded by that, and no others:

- "A Kept retired row stays on the Watchlist" — it does not any more. A Keep on a wholly retired
  company leaves the Watchlist; a Keep on a company a live Source also found stays, shown under
  that live row. The swipe itself is still never deleted, which was this ADR's load-bearing
  point and still is.
- "The Attributions and Attendances already recorded still show" — they are still not deleted,
  and they are no longer shown for an Archived Company Profile.
- "Retired Sources are deliberately included" in `readHostMatchProfiles` — they are not, so no
  new Attendance is written against an Archived company.

"Nothing is deleted" is unchanged and is the whole point of that marker: ADR 0031 is phase 1 of
two, and the hard delete is a later Ticket it permits and does not perform. The per-row column
rejected under Considered Options below is also still rejected on its own terms — retirement is
a fact about a Source — and `archived_at` records something else, a per-company decision that
this company should not be in the Catalogue at all. ADR 0031 says why the two are different.

Rolodeck is a Deck of early-stage startups. Two of its Sources mostly are not, and on
2026-11-30 Jack took both out of the Deck.

- **`sec-form-d`, 261 Company Profiles.** The Source is every Californian Form D filer, which
  is not the same population as every Californian startup: REITs, mortgage trusts, holding LPs
  and Los Angeles retailers file one too. Not one of the 261 rows carries a `website` or a
  Founder, 257 of them are Sector `other`, and each `description` is a sentence
  `lib/ingest/sec-form-d.ts` generates from the filing's own fields rather than anything the
  company wrote about itself. A card built from one says almost nothing a reader can act on.
- **`show-hn`, 785 Company Profiles.** Every one is Stage `pre-seed`, which docs/adr/0009 and
  `lib/ingest/show-hn.ts` are both honest about: it is a population assumption, not a fact any
  post states. Jack's judgement, having read them, is that they are mostly side projects rather
  than companies, and that is a judgement about the Source and not about the parser.

So both are **Retired Sources**: Sources the pipeline no longer runs, whose Company Profiles
stay in the Catalogue but which the Deck does not deal, and which News and the team-page
enrichment do not spend requests on. CONTEXT.md carries the term.

## What retiring a Source does

`db/retired-sources.ts` holds the whole decision in two exports: `RETIRED_SOURCES`, built from
the two Sources' own slug constants, and `fromLiveSource`, the predicate
`notInArray(profiles.source, [...RETIRED_SOURCES])`. It is the only place either slug is listed
as retired, and the four queries that exclude a Retired Source each use that predicate rather
than restating a slug. That is how `DECK_RANK_WEIGHTS` is already done: a named constant beside
the query, recorded in an ADR.

1. **Nothing runs them.** `.github/workflows/ingest-sec-form-d.yml` and `ingest-show-hn.yml` are
   deleted. Deleting them, rather than only removing their cron, is forced:
   `lib/ingest/workflow-schedules.ts` refuses a caller of `ingest-run.yml` with no
   `schedule.cron`, because a Source with no cadence has no cadence to be late against. Deleting
   them also takes both Sources out of the freshness check with no other change, since a Source
   is a caller of that workflow and nothing else. `ingest-run.yml` no longer declares or passes
   `SEC_EDGAR_CONTACT`, there being no caller left to supply it.
2. **The Deck does not deal them.** `fromLiveSource` goes into `readDeckPage`'s `dealable`
   subquery, beside the excluded-Sector clause and so **before** the `sibling_rank` window.
3. **The coverage report measures the same Deck.** `readPersonaDeck` in `db/coverage.ts` applies
   it at the same point, and `db/coverage.test.ts`'s parity test is what holds the two together.
   The catalogue-health section still counts every row and still names both Sources in its
   per-Source table: retiring a Source leaves its rows in the Catalogue, so a report that hid
   them would stop saying how much of the Catalogue is not dealt.
4. **News and the team pages skip them.** `readCatalogueCompaniesForNews` in `db/news.ts` and
   `selectTeamPageCandidates` in `db/team-pages.ts` both gain it.

## Nothing is deleted

The rows stay. Three reasons, and the first is the one that settles it:

- **A swipe is a reader's judgement about a company, and deleting the row deletes it.**
  `swipes.profile_id` cascades, so deleting the 1,046 Company Profiles would delete every Keep
  and Pass recorded against them and every Watchlist entry holding one. Jack has Kept companies
  from both Sources.
- **Ingest cannot do it anyway.** `rolodeck_ingest` holds `select`, `insert` and `update` on
  `profiles` and no `DELETE` at all (docs/adr/0013), so a deletion would need either a wider
  grant or a migration, and widening that role needs its own ADR.
- **Nothing is being asserted about the rows.** They are the same honest record of what EDGAR and
  Algolia said that they were yesterday. What changed is what the product does with them, which
  is a decision about a Source.

So this is a read-side change: no migration, no grant change, and no write to an existing row.

## The Sibling rule

A company two Sources both found is two Company Profiles sharing a `name_key` (docs/adr/0008),
and docs/adr/0024 deals it once, under the Sibling its own order ranks first. Retiring a Source
could have taken such a company out of the Deck entirely, and the predicate's **position** is
what stops it:

- `fromLiveSource` sits before the `sibling_rank` window, so a retired row is no part of the
  window at all and the company is dealt under the live Source's row. Filtering after the window
  would have made a company whose best-ranked Sibling was a Show HN row vanish instead — which
  docs/adr/0024 already rejects in so many words for a Sector exclusion: "A Sector exclusion that
  takes out the best-ranked sibling takes out the company."
- **A swipe on a retired row still answers for the whole company.** `undecidedBy` has no Source
  clause and gains none. A reader who Passed Sprocket when the Deck still dealt it from Show HN
  has judged the company; dealing it again under its YC row would ask them twice, which is the
  thing docs/adr/0024 exists to prevent.
- **A Kept retired row stays on the Watchlist.** `readKeptProfiles` and
  `isNewestDecisionForCompany` have no Source clause either. The reader Kept that company, and
  retiring a Source is not a reason to take it off their list.
- **The Sibling fill is unchanged.** `deckColumns`' `filled` reads a retired Sibling's `website`,
  `location`, `founders` and `links` exactly as it reads any other's. YC companies post Show HN
  launches, so a Show HN Sibling is often the same company, and its website legitimately fills a
  blank on the YC row. The fill only ever fills a null and never overrides a stated value, and
  Siblings in an excluded Sector already fill in the same way.

## Why News and the team pages skip them

docs/adr/0022's argument for gathering across the whole Catalogue is that the work is spent on
companies Users could be dealt, whoever has Kept what. A Retired Source's row cannot be dealt, so
that argument stops applying to it and the work buys nothing. This narrows docs/adr/0022 by
following it rather than by contradicting it.

It is not free to leave in. On 2026-11-30 News's site-recovery queue held 5,830 Company Profiles
waiting at 200 a run, and Show HN's 785 rows — every one of which carries a website — are in it.
The team-page enrichment reads each candidate's own site with a model, so every side project in
that queue costs money for a card no reader will ever see.

The cost of skipping them is real and small: a reader who Kept a lone Show HN or Form D company
gets no new News for it. The `news_items` already stored are untouched, `readNews` and
`readNewsForProfile` have no Source clause, and the Attributions and Attendances already
recorded still show.

## Considered Options

**Delete the rows.** Rejected above: it cascades to Users' swipes and their Watchlists,
`rolodeck_ingest` cannot delete from `profiles`, and Jack ruled it out. It also throws away the
record of what the two Sources actually said, which is the thing that would have to be
re-scraped if the judgement were ever revisited.

**Keep ingesting them and hide them on read.** Half of the cost is the ingest itself: a weekly
EDGAR crawl and a weekly Algolia read, and the News and team-page work their rows then generate.
A Source nothing reads from is not worth polling politely once a week, and leaving the workflows
in place would leave a green scheduled run saying the opposite of this decision.

**A per-row flag column, `retired` or `dealable`.** Rejected: it needs a migration and a wider
grant for the ingest role, and it records the wrong thing. The decision is about a whole Source,
not about individual rows, so a column would store 1,046 copies of one fact and invite a future
Ticket to set it per row — which is a judgement about a company, and a different decision from
this one.

**A hard-coded Sector exclusion, or filtering `other` and `pre-seed`.** Rejected because it is
not what was decided. 257 of the Form D rows being `other` is a symptom, and the honest `other`
of a real company (CONTEXT.md, docs/adr/0015) would be caught with them. Stage `pre-seed` is the
early-stage brief, not a thing to filter out. The decision names two Sources, so the code names
two Sources.

**Filtering after the ranking rather than before.** Rejected: see the Sibling rule above. It is
the simpler clause and it loses companies a live Source also found.

## Consequences

Roughly 1,046 of the Catalogue's Company Profiles stop being dealt, which is most of what a
persona's Deck count will drop by in the next coverage report. That is the point: the report has
been counting cards nobody should have been dealt.

`lib/ingest/sec-form-d.ts`, `edgar.ts`, `form-d-run.ts` and `show-hn.ts` stay, with their
fixtures, their tests and their `package.json` scripts, and `SEC_EDGAR_CONTACT` stays in
`.env.example` because the hand-run Form D script still needs it. Both scripts still run by hand
and still write rows; their docstrings say that the Source is retired and that what they write
the Deck will not deal. Reinstating a Source means writing its caller workflow again and taking
its slug out of `RETIRED_SOURCES`, which is a change to one line and a new ADR amending this one.

The `SEC_EDGAR_CONTACT` repository secret on GitHub is now named by no workflow. Only Jack can
remove it, and it is harmless where it is.
