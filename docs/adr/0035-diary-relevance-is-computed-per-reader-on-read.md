---
status: accepted
---

# Diary Relevance is computed per reader on read, never stored, and never an Attendance

Diary events on 2026-12-02 and 2026-12-04 showed all upcoming startup events in the Bay Area
above a floor of 60 days out, and the reader could not control which Events appeared: Jack's
Diary was a window on the Catalogue, in the same order and counts for every User. As of Ticket
#457 this changed: Events are now ranked by how they relate to each reader's own Keeps, and
unless a reader chooses otherwise, the default view shows only the Events most closely tied to
the companies they are watching. This ADR records that ranking: how it is computed, where, and
why it is not stored.

## The four tiers

One Event gets the single strongest tier that applies to that reader:

- **Confirmed**: a Kept company has a stored Attendance at the Event — a Source stated the
  company hosts or presents. This is the Event today's `important` flag, surfaced by name and a
  star.
- **Possible**: no stored Attendance, but the Event's title, URL host, venue or platform slug
  names a Kept company. This is evidence the company may be there, stated by no Source and never
  an Attendance. Shown to the reader with a label and a distinctive border.
- **Loose**: no Kept company named anywhere, but an Event-attending company (Kept or not,
  selected from a Source's stated Attendances) is in a Sector the reader cares about. The
  Watchlist's own Sector ranking feeds this tier.
- **None**: nothing above holds. An Event with no known Attendance and no relation to the reader.

An Event a reader has not Kept any companies for shows only Events with no tier assigned —
every Event reads as `none`. The first time that reader Keeps a company the same Events'
relevance tiers recompute, and the tiered Diary reveals.

## Computed on read, never stored

`classifyEventRelevance` in `lib/diary/relevance.ts` is a pure function. It reads the Event's
own row (title, URL, venue, platform slug, Attendances), the reader's Kept companies and their
Sectors, and the reader's User Profile sectors and exclusions. It returns a tier and a list of
which Kept companies matched and by what evidence. It is never persisted: no migration, no
column on `events` or `event_attendances`, and no insertion into a new table. `readDiary` calls
it in TypeScript once per Event per read, in memory, against an in-memory list of Kept companies
read once per call; the Diary page receives the tier and matched list as part of the payload and
renders them. A second reader gets different tiers for the same Event on the same read.

The same applies to the Diary page's split of Events into visible and hidden: the 5-per-day-per-tier cap that hides loosely linked and unrelated Events in a revealed section, and the
grouping of past and upcoming, are computed on the client by `app/(app)/diary/diary.tsx` on each
render, never stored. `matchedCompanies` and `relevance` on each `DiaryEntry` are the data it
reads.

## Possible evidence is a hint, never an Attendance

An Event a reader is told "possibly" matches a Kept company because the Event's title or venue
names that company is not an Attendance: nothing says that company will be there, and no Source
stated it. The title rule reads an Event's own `name`; the venue rule reads the `location`; the
link rule reads the Event's `url` and matches against the company's website host; the slug rule
reads the first path segment of a platform Event's URL — `luma.com/cognition-demo-day` reads as
"cognition" — against the company's distinctive name. All four rules are deterministic: the same
Event and the same reader always get the same matches.

The title and venue rules normalize text the same way company names are normalized — case-folded,
punctuation dropped, whitespace collapsed — and check for whole-word containment, so "Cognition
x Windsurf Demo Night" reads "Cognition" but "Cognitive" does not. The list of stop-listed
company names — common words like "Scale" and "Ramp" that happen to be company names — also
lives here: a company on the stop list only matches if the link rule (a website host match)
already held, since a name that short and common in a title is as likely a coincidence as a
statement.

**Possible evidence never creates an Attendance.** An Attendance exists only where a Source
stated it in `event_attendances`. An Event read as "possible" tells a reader "this Event might
be relevant because of this hint in the title or venue"; it does not state anything about who
will be there, and a Company Profile that stops Keeping the Event's URL — a company whose own
site moves, or a platform that changes its URL structure — leaves the Event's tier exactly as it
was: re-read the same way, for the same hints, and never marked important by the same company
again.

## The 60-day window

The Diary's upcoming view bounds Events to a 60-day window, a floor chosen to constrain the
view to what a reader could plausibly plan around. Events starting more than 60 days in the
future are out of scope; past Events shown in the second half are uncapped. Where enforced,
this window is a read-time filter applied on every call to `readDiary`, never stored.

## Default view and the reveal

Where a reader has Kept at least one company, the default Diary view shows all Events in the
confirmed and possible tiers, ordered soonest-first, with no per-day cap. All loosely linked and
unrelated Events (loose and none tiers) are hidden by default and appear only behind a reveal
control that the Diary page renders once per day, labeling it with the count of hidden Events
and their tiers. Within each tier (loose and other), the reveal also applies a 5-per-day cap:
the first five Events of one day show, then a "+N more on <date>" toggle for the rest. This
keeps a day with many loosely linked or other Events readable: an Event the reader does not
uncover stays in the Diary and stays queryable, only hidden from the first scan.

Where a reader has never Kept a company all Events read as `none` and all are hidden; the Diary
page shows an empty state tied to the number of Keeps instead of a list.

## Why not stored

Storing a tier would require deciding when it changes: every time a reader Keeps or Passes a
company? Every time a company an attending Source states is added or removed? Every time a Sector
preference changes? The result would be either a migration and a column per read happening on
every change to any of three different tables, plus cascading stale data to cache and clear, or
a decision that tiers update on first read after a change and are stale until then. Neither
choice helps: a Diary read always has to call `classifyEventRelevance` anyway in case the read
itself changes the data (new Attendances from ingest, new Keeps, new Sectors), so storing adds
only complexity.

Computing in TypeScript after a Postgres read is also the choice Company Profiles' Deck ranking
made — see `db/coverage.ts` and the Deck's own predicates — for the same reason: the read
happens in Postgres on the rows that exist now, and the ranking happens in memory on the result,
so a second user and a first user diverge on the same run without either one needing a schema
change or a row to differ.

Possible evidence also cannot be stored as an Attendance without violating what CONTEXT.md says
Attendance is: a Source's own statement that a company attends. The Possible tier is the
Diary's own reading of the title and venue, never a Source's claim. Storing one would be a
second column or a second table to track the difference, and nothing here needs it: the evidence
is recomputed each read and displayed to the reader the same way.

## What is out of scope

- Persistence of tier assignments or reader preferences ("I always hide loose Events"). This is
  the Diary's own decision: relevance is compute once per read and reveal toggles are not saved
  to a User Profile.
- Watching a company via email, or following Events in Slack: a reader subscribes to their own
  Watched companies and their own Diary.
- Changing which company a Source's own Attendance statement points to, or weighting Sources
  differently. Attendances are always Source-as-stated; `docs/adr/0033` decides which Listings
  an Event is shown as, never which company an Attendance means.
