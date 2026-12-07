---
status: accepted
---

# An Event listed by two Sources is collapsed where it is read, not where it is written

On 1 December 2026 Jack opened the Diary as a new User and saw "How to train LLMs to beat
frontier models" three times at 6:00 PM, and "Agentics Foundation Meetup" beside "Agentics
Foundation San Francisco" at 5:30 PM. Nothing was wrong with any row. Events ingest is idempotent
on `(source, external_id)` per docs/adr/0008, so an Event two Sources both list is two rows, and
`readDiary` showed both.

This was a known cost twice over. The `LUMA_CALENDARS` comment in `lib/ingest/luma-calendar.ts`
recorded it — "two calendars cross-listing one Event is two Events in the Diary" — and
docs/adr/0030 left de-duplicating an Event that Cerebral Valley and a Luma calendar both list out
of scope, pointing at the same reasoning: reconciling two Sources' accounts of one thing is its
own decision, not a thing to do inside "write the row". **This is that decision**, and like
docs/adr/0024 before it, it takes on only the cost.

**An Event is one entry in the Diary and one row on a Company Profile's Events tab, however many
Sources listed it, and however many URLs one Source listed it under.** The last clause is not a
hypothetical: `db/fixtures/cerebral-valley-sf.html`, captured on 30 November 2026, states the LLM
workshop twice inside one Source — once as `https://luma.com/skwlv4im` and once as
`https://builder.aws.com/connect/event/f75e5fdf-9e5a-3c10-9057-2592e9919a60` — so a rule about
Sources alone would have left Jack's first example exactly as he found it.

## What is unchanged

**The write key is still `(source, external_id)`.** docs/adr/0008 is kept exactly as it stands:
each Source keeps its own row — its own **Listing** of the Event — with its own provenance and
its own idempotence, and a re-run of a Source still updates the row it wrote before rather than
adding another. Nothing here is part of the key, so no Source's re-run depends on the identity
rules having been right.

**The rows are not merged, and physical merging was considered and rejected.** It is the honest
fix and it is out of scope, for a reason this side of the Catalogue states more sharply than the
Company Profile side did: `event_attendances` points at `event_id`. Merging two Listings means
moving or rewriting every Attendance at the losing row, and an Attendance is a Source's own
statement — the one thing CONTEXT.md says is never inferred — so the merge would have to decide
which Source's statement survives, and nothing here is qualified to. It would also need a rule
for which Listing's title, venue and start time is the Event's, which is the decision
docs/adr/0008 deliberately did not take and docs/adr/0024 and docs/adr/0028 both declined again.
No row is deleted, no Attendance moves, no column is added and no migration is written.

## Identity

`resolveEvents` in `lib/ingest/event-identity.ts` is the whole of it, as a pure function over
`{ id, source, externalId, name, startDate, startTime, location, url }`. It joins Listings with a
union-find, in this order:

1. **The same canonical page is the same Event.** Both `url` and an `externalId` that is a URL are
   reduced by `canonicalEventUrl`: the host lower-cased with a leading `www.` gone, the query
   string and the fragment dropped, a trailing slash dropped, the scheme and the path kept. So
   Cerebral Valley's `https://www.meetup.com/foo/events/317300969?utm_source=cerebralvalley` and a
   bare `https://meetup.com/foo/events/317300969/` are one key, and a Luma calendar's JSON-LD
   `@id` of `https://luma.com/skwlv4im` is the same key as Cerebral Valley's `url` for that page.
   Two Listings sharing any one key are joined. An `externalId` that is not a URL — a Techmeme
   iCalendar `UID` — is a key of its own, compared only against other non-URL `externalId`s after
   the same trim and case-fold, because a UID and a URL are not two statements about the same
   thing.
2. **Otherwise the same start, with a compatible title and the same venue, is the same Event.**
   The start is `startDate` with `startTime` where the Source stated one; a missing start time
   matches another missing start time and nothing else, so a Techmeme all-day listing is never
   joined to a 6:00 PM Luma one on the strength of the day — except as Ticket #482 widens that
   one case below. The venue is the location string trimmed, case-folded and with its whitespace
   collapsed, and a null location only ever matches another null. Titles are compatible when
   their normalised forms are equal — trimmed, case-folded, punctuation dropped, whitespace
   collapsed — or when their _reduced_ forms are equal or one is a prefix of the other. The
   reduced form drops trailing phrases that are a Bay Area place in `BAY_AREA_CITIES`, or one of
   `meetup`, `meet-up`, `mixer`, `happy hour`, `after hours`, `event`, `session`, `talk`, `panel`
   and `sf`. "Agentics Foundation San Francisco" and "Agentics Foundation Meetup" both reduce to
   `agentics foundation`, which is Jack's second example and the one a URL rule or an exact-title
   rule would both have missed.

   A missing start _time_ is not the same refusal as a missing start _date_: on 7 December 2026
   Jack saw the Diary show "LangChain Presents: Engineering Persistent Agents" (6:00 PM, the
   Exploratorium) beside "LangChain Presents: Engineering Persistent Agents at the Exploratorium"
   (no time shown, same venue) as two entries for one evening. A date-only Listing now joins a
   timed Listing on the same `startDate` where their venues agree and their titles are
   compatible, guarded the same way the null-venue case above is: only where every such candidate
   on that date already resolves to the same Event. A 6:00 PM session and an 8:00 PM one sharing
   a title and a venue are two different Events — rule 2's own bucket already leaves them apart —
   and a date-only Listing compatible with both joins neither, for the same reason a null-venue
   Listing never bridges two differently-venued Listings: joining either one on the strength of a
   match with the date-only Listing alone, rather than with each other, is exactly what rule 3
   refuses. "Venues agree" here is wider than the exact `venueKey` equality above, because the
   Exploratorium pair state the venue two different ways — "Exploratorium" against "Exploratorium,
   Pier 15, San Francisco, CA" — so agreement also holds where one Listing's venue _name_ (the
   first comma-separated segment of its location) equals the other's. That same venue name is
   what lets a title's own trailing "at the Exploratorium" be dropped before the titles are
   compared, where the dropped phrase names this Listing's own location and not an arbitrary
   place.

   None of this changes which Listing of a joined group a reader is shown: the preference order
   below — Luma first, then the most Attendances, then the lowest id — still decides it, exactly
   as it already did for a group the null-venue case or rule 1 joined.

3. **Never the start and the venue alone.** Cerebral Valley states "San Francisco, CA" for nearly
   every Event it lists, and two different Events can start at the same minute in one city. A
   bucket of Listings sharing a start and a venue is not a group; only the pairs in it whose
   titles agree are joined.

**A URL that names a website is not an identity**, which is rule 1's version of docs/adr/0028's
"a platform host is not an identity". Techmeme's conference feed states
`URL:https://www.techmeme.com/` on every one of its `VEVENT`s — 148 of them in
`db/fixtures/techmeme-events.ics` — and identifies each Event by its iCalendar `UID` instead. Read
naïvely, rule 1 would have made that whole feed one Event, which is a worse bug than the one this
ADR fixes. So a canonical URL with no path states nothing about which Event this is, and neither
does **any rule 1 key some Source states for more than one of its own Listings**:
`(source, external_id)` is unique, so two rows of one Source are two Events by that Source's own
account, and a Source stating one key on both of them is stating an index, or a label, rather than
which Event this is. That second test weighs every key rule 1 joins on and not only the one off
`url`, because the rule treats them alike: a feed whose `@id` is its own listing page states one
page as `externalId` while its `url`s differ, and a feed whose `UID` is a constant — or two of
whose `UID`s differ only in case or surrounding space, which the unique index permits and the key
folds together — states one identifier for two Events. Both tests are on the rules rather than
on a list of known Sources, because per CLAUDE.md scraped data is hostile — a feed whose shape
makes a rule meaningless has to be refused by the rule, not trusted not to arrive. A refused key
costs nothing: its Listings go to rule 2, which is where everything a page does not identify
already goes.

Fuzzy matching stays out, as docs/adr/0008 and docs/adr/0028 left it: no edit distance, no
embeddings, nothing beyond the prefix rule above. The prefix half has the cost it has for a
company name — "Agentics Meetup" reduces to `agentics`, which is a prefix of
`agentics foundation` — and it is acceptable here for the reason it is there: two titles only ever
meet that test when their Sources already agree about the minute and the venue.

`resolveEvents` is deterministic. The same Listings in any order give the same groups and the
same joins, because every bucket is enumerated in key order, every pair within one in id order,
and a group's root is always its lowest id. `lib/ingest/event-identity.test.ts` shuffles the
captured list twenty times and holds it to that, which it has to: the Diary, the Events tab and
the coverage report all have to agree about what an Event is.

## What a reader is shown

**The Attendances are the union of every Listing in the group.** An Event is important to a
reader when a company they have Kept is stated to attend any of its Listings, and the Kept
companies named under it are every Listing's, de-duplicated by Company — the existing
`company_id` grouping, through `isNewestDecisionForCompany`. A Source that matched the Catalogue
is not silenced because another Source's row was the one shown.

**The Listing shown is the one on `luma.com` where the group holds one, then the one with the
most Attendances, then the lowest `events.id`.** Luma first because a Luma page is the Event's
own page — it states the hosts `lib/ingest/luma-event-hosts.ts` reads, and it is where a reader
goes to register — whereas a curated list's copy of a title and a venue is a summary of it.
Attendances next, because a Listing that matched the Catalogue is the one this product can say
most about. The lowest id last, so a group with neither answer reads the same way on every run.

**A blank field is filled from a sibling Listing, in preference order, and a stated field is
never overwritten.** This is exactly the fill rule a dealt card applies to its Company Siblings
(docs/adr/0024, unchanged by docs/adr/0028): the shown Listing's own value wins, and only a blank
reaches for another's, so a reader never sees two Sources' values for one field blended. `name`
and `url` are `not null` on `events`, so today the fill only reaches `start_time`, `end_date` and
`location` — a Luma calendar that states the page and the day and nothing else is shown with the
curated list's 6:00 PM and its "San Francisco, CA".

The collapse is over the rows a reader's own query returned and no others. A Listing the Diary's
area or title filters left out is not a Listing of the Event in that Diary, which is what keeps
the entry shown one that passed those filters. Ordering is still Postgres's: each group takes the
position of the Listing it is shown as, so the result is in the `order by` the statement asked
for and this codebase does not reproduce the database's collation in TypeScript.

The Diary's two halves — past and upcoming, with `include=past` — are collapsed one at a time,
because they are two lists with two orders rather than one list of rows. So two Listings that
disagree about the day can straddle that boundary and be shown in both halves. That is left as
it is deliberately: two Sources disagreeing about when an Event is are telling a reader two
things, and showing both days under the headings they belong to is more use than dropping
whichever one lost the preference order.

`DIARY_PAST_LIMIT` becomes a ceiling on rows rather than a count of Events: thirty past Listings
of twenty-eight Events read as twenty-eight entries. The Diary has no paging for the difference
to break, and "about a fortnight" survives either reading.

## The report counts the duplicates

Catalogue health gains two figures, aggregates only and no Event named:
`duplicate_event_groups`, the groups of two or more Listings `resolveEvents` joins across the
whole `events` table, and `duplicate_event_rows`, the extra rows those groups hold — the sum of
their sizes less their number. They are the events-side counterpart of `sibling_groups`, and they
are how anyone can see what this collapse is doing without reading a Diary.

`eventsPerWeek` counts Events rather than rows, after the same collapse `readDiary` applies for a
Bay Area reader with no Keeps, since a cross-listed Event counted three times is exactly the
number that report exists to be trusted about. Both are computed in TypeScript, by the same pure
function the readers run, rather than described a second time in SQL: `db/coverage.ts` is built
on the Deck's and the Diary's own predicates everywhere else for the same reason.

## Considered Options

**Dedupe at ingest: refuse to write a second Listing of an Event another Source already holds.**
Rejected, and it is the mirror of the write-side option docs/adr/0024 rejected. It cannot answer
for the rows already written, so a read-side rule would be needed anyway; it makes one Source's
re-run depend on another Source's rows, so re-running Cerebral Valley after a Luma calendar would
produce a different Catalogue than the other order; and it would silently lose the Attendances
the refused Listing states, which is a Source's own statement being dropped by a parser. The
Source that happened to run first would become the authority on every Event it listed.

**A stored `event_group_id`, written by ingest the way `company_id` is.** This is what
docs/adr/0028 did for Company Profiles, and the Ticket allowed it if read-time grouping proved
too expensive. It did not: the Diary reads the Events in one area, which is hundreds of rows, and
grouping them is a pass over an array. So this would be a column, a migration and a widening of
`rolodeck_ingest` (docs/adr/0013) bought with nothing, and a second home for the answer that
could disagree with the function. Left for the Ticket that measures the Diary getting slow.

**Collapse in the client.** Rejected for the reason docs/adr/0024 gives: the server is where the
filtering, the ordering and the limiting happen, so a page that hid a row would be a page with a
hole in it, and the count a reader sees would stop being the count the query made.

**Group by title, start and venue alone, with no URL rule.** Simpler, and it throws away the one
statement a Source makes that is about which Event this is. Two Sources do not state a venue the
same way — `eventCitiesOf` in `lib/location/bay-area.ts` exists because Luma states "Venue, City"
and Cerebral Valley states the city — so a venue rule alone leaves two Listings of one page apart
whenever one of them names the room. The page is also the only thing that joins two Luma
calendars cross-listing an Event under two titles, which is the case the `LUMA_CALENDARS` comment
was written about.

**Group by URL alone.** Equally simple, and it misses the Agentics pair: a Luma page and a Meetup
page for one evening share no URL, state the same minute and the same city, and are not titled
the same. That pair is why rule 2 exists at all.

## Consequences

`BAY_AREA_CITIES` is now exported from `lib/location/bay-area.ts`, for the title reduction. It is
read rather than copied for the reason the list exists: there is one answer in this codebase to
"is that a Bay Area place".

Nothing about ingest changes. Two Sources still write two rows, `events` still holds both, and
`db/events.test.ts` still holds "the same id from two Sources is two Events" — a statement about
the table, which is where it belongs now that it is no longer a statement about the Diary.

The `LUMA_CALENDARS` comment and docs/adr/0030's "out of scope" note both now cite this ADR
rather than recording a deferred cost, since the cost is paid. CONTEXT.md gains the word
**Listing** for one Source's own row for an Event, which is what the identity rules group and
what the fill rule fills from.

This ADR does not disturb docs/adr/0008 (ingest is idempotent on the Source and a key),
docs/adr/0019 (an Event and its Attendances are Catalogue and nobody owns them), docs/adr/0030
(what may be an events Source), docs/adr/0013 (ingest connects as a scoped role, unwidened here)
or docs/adr/0028 (which Company Profiles are one company — a different kind of duplicate, and
still the only one that decides whose Keep answers for whom).
