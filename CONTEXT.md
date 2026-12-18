# Rolodeck AI

A fully AI-authored swipeable deck of Bay Area startup profiles, deployed at
https://rolodeck-ai.vercel.app. It began as a stress test of an unattended dispatcher and is
the product now; ADR 0012 records where that changed.

Runs on this repo are dispatched by `foreman`, whose vocabulary it inherits as-is: Ticket,
Run, Gate and Acceptance Criteria are defined in `foreman`'s own documentation and are not
redefined here. Bounce and Lane are not used: a pull request that needs more work gets
another Run, and there is one kind of agent.

## Language

**User**:
A person with an account, who works through the Deck and Keeps what interests them. Anyone may
become one; see `docs/adr/0020`. A User is never a Founder: Founders are the subject of the
product and the two never meet. There is no role above User and no administrator.
_Avoid_: owner, member, account, customer

**Company Profile**:
One startup's record in the Deck: name, description, sector, stage, and provenance. Part of the
Catalogue, so the same Company Profile is the same row for every User. Formerly just "Profile";
qualify it always now that **User Profile** below is a distinct thing.
_Avoid_: card, entry, listing, and the bare word Profile

**Company**:
The identity behind the Siblings: one real company, however many Sources found it, held as a row
in `companies` and pointed at by `profiles.company_id`. It carries no fields of its own — a
Company is not a better Company Profile, it is the answer to "are these two rows the same
company?" — and it is assigned by the rules in `docs/adr/0028`: a shared website host with
compatible names, or a shared name where at most one host is stated and the place or a Founder
agrees. Two different website hosts are never one Company.
_Avoid_: entity, canonical profile, the master record

**Siblings**:
The Company Profiles sharing one `company_id` — one Company that more than one Source found,
which `(source, name_key)` keeps as one row per Source. Siblings are peers: nothing merges
them or decides which Source is right. The Deck deals one of them, and the Watchlist and the
News page name the company once, by collapsing them where they are read. See `docs/adr/0008`,
`docs/adr/0024` and `docs/adr/0028`, which moved the collapse off `name_key`. The dealt card
also fills a field its own row leaves blank from a Sibling that states it, and never overwrites
a field its own row states, and it names every Source that found the Company.
_Avoid_: duplicate, copy, match, the merged company

**Founder**:
A person a Source states is behind a Company Profile, stored as that Source stated them: name,
and where stated, role, biography and links. Never an email address. Where the Source states
nobody, a Founder may instead be read from the company's own site, attributed `enriched`, and
only if the page states their name verbatim. See `docs/adr/0016`. Founders are the subject
of the product and never its users, and not entities of their own: someone who founded two
companies is two Founders.
_Avoid_: team member, contact, person

**Catalogue**:
Everything the pipeline gathers and every User sees identically: Company Profiles, Founders,
News, Events and Attendances. Nothing owns it. The line it draws is with the personal half, a
User's own swipes and User Profile, which nobody else can read. See `docs/adr/0019`. A company
its own Source states has exited — acquired, public, inactive — is not admitted to the Catalogue,
and one already in it is Archived the next time that Source says so. Holding a row and showing it
are different things: an Archived Company Profile is still in the Catalogue and is shown nowhere.
_Avoid_: library, dataset, corpus, the pool

**User Profile**:
One User's stated preferences, which rank their Deck: sectors, stages, area, exclusions. Private
to that User. Ranks rather than filters, except excluded Sectors and a stated area's known
misses; see `docs/adr/0011` and `docs/adr/0034`. Area is a choice, not free text: Bay Area, or
not set. Bay Area leaves a company known to be outside it out of the Deck and otherwise ranks
Bay Area companies higher; not set filters nothing and ranks by no place at all. The Diary shows
Bay Area Events either way, so stating an area never widens it.
_Avoid_: settings, preferences, brief, an area of your own

**Area**:
A User Profile's one stated place preference: Bay Area, or not set — no third choice and no free
text. Once Bay Area is stated, a Company Profile known to be elsewhere — its filled `location` is
non-null and not a Bay Area city — is left out of the Deck entirely, not merely ranked last; a
company whose filled location is unknown is not a known miss and still appears, ranked after Bay
Area companies. Not set filters nothing and ranks the Deck by no place at all. Either way the
Diary still shows Bay Area Events, and a company already Kept stays on the Watchlist regardless
of its location. See `docs/adr/0011` and `docs/adr/0034`.
_Avoid_: location, region, Anywhere

**Deck**:
The ordered set of Company Profiles a session works through, ranked by the User Profile. Every
Company Profile not yet swiped appears except those in an excluded Sector, from a Retired
Source, Archived, or — once the User Profile states Bay Area — known to be outside it, and one
per company where Siblings would otherwise deal it twice. Each of those exclusions is applied
before the Siblings are collapsed, so a company one live, un-Archived, not-known-elsewhere
Source found is dealt under that row rather than lost with the one that was excluded. See
`docs/adr/0011`, `docs/adr/0024`, `docs/adr/0025`, `docs/adr/0031` and `docs/adr/0034`.
_Avoid_: feed, list, queue

**Keep** / **Pass**:
The two swipe actions on a Company Profile. Keep marks it worth a conversation and puts the
company on that reader's Watchlist; Pass dismisses it from that reader's Deck for good, without
deleting the Company Profile — the card does not come back on the next visit, and nothing lists
what was Passed. Either answers for the whole company, Siblings included, and the newest of them
is the one that counts. Final unless the reader Undoes it straight away.

A swipe is never deleted by anything the pipeline does, and Archiving a company does not delete
one. What a reader sees change is the Watchlist: a Keep on a Company every Sibling of which is
Archived stops appearing there, and a Keep recorded against an Archived Sibling of a company that
still has a live one goes on appearing, under that live row. See `docs/adr/0031`.
_Avoid_: like/dislike, save/skip, accept/reject

**Undo**:
Taking back the decision just made, on the Deck and only there: the most recent Keep or Pass,
and nothing older. It deletes that swipe rather than recording a third kind of decision, so the
Company Profile is one the reader has not judged again and the Deck deals it next. The
Watchlist has no Undo; its Pass is a decision like any other.
_Avoid_: unswipe, revert, restore

**Sector**:
A Company Profile's industry, drawn from a closed list of twelve so a User Profile's stated
preference has something fixed to rank against: `ai-ml`, `developer-tools`,
`data-infrastructure`, `saas-enterprise`, `fintech`, `health-bio`, `security`,
`hardware-robotics`, `climate-energy`, `consumer-marketplace`, `vertical-saas`, `other`. Every
Source maps its own raw sector text onto one of these at ingest, rather than writing free
text; `other` is the honest answer when nothing else fits, not a bug.
_Avoid_: industry, category, tag

**Stage**:
A Company Profile's funding stage: `pre-seed`, `seed`, `series-a`, `series-b-plus`, `growth`, or
`not-stated` where the Source gave no stage and none could be derived. `not-stated` is the honest
answer for a company whose round nobody stated, as `other` is for Sector, and is never a
preference a User Profile can state. See `docs/adr/0015`.
_Avoid_: round, series

**Provenance**:
Where a Company Profile field's value came from: `scraped`, `enriched`, or `jack`. Carried
per field, not per Company Profile, matching rolodeck's own rule so the two repos stay
comparable.
_Avoid_: source, origin

**Source**:
One place Company Profiles are ingested from — Y Combinator's company pages, an accelerator's
own batch pages — named as a lowercase slug. A Source is where a record came from; its
Provenance is what kind of value each of its fields is.
_Avoid_: feed, provider, site

**Retired Source**:
A Source the pipeline no longer runs. Its Company Profiles stay in the Catalogue, but the Deck
does not deal them, and News and team pages do not spend requests on them. `sec-form-d` and
`show-hn` are the two; the list is `RETIRED_SOURCES` in `db/retired-sources.ts` and nowhere else.
See `docs/adr/0025`. Retiring a Source is a decision about a Source and is not the same decision
as Archiving a company, though as of `docs/adr/0031` every row either Retired Source wrote is
also Archived — which is what took them off the Watchlists that had Kept them.
_Avoid_: disabled, archived, removed, and Archived, which is a different thing

**Archived**:
A Company Profile — or, where every Sibling of a Company is one, the whole Company — hidden from
the app and not deleted. It appears on no Deck, no Watchlist, no News page and no Diary, and is
not queued for News, team-page or Open-roles work; the row itself stays, and so does every Keep,
Pass, News Attribution and Attendance pointing at it. Two things archive a company and nothing
else does: every Source that found it is a Retired Source, or a live Source's own page states it
has exited. `archived_at` and `archived_reason` carry it, `notArchived` in `db/archived.ts` is the
one predicate that hides it, and a hard delete is a later decision this one does not make. See
`docs/adr/0031`.
_Avoid_: deleted, removed, retired, disabled, hidden

**News**:
Articles about a Company Profile. Part of the Catalogue: gathered for every Company Profile in
the Catalogue from a live Source and not Archived, whoever has Kept it, and read by the Users who
Keep that company. See `docs/adr/0022`, which amends `docs/adr/0019` on who gathering is for,
`docs/adr/0025` on why a Retired Source's rows are left out, and `docs/adr/0031` on why an
Archived company's stored Attributions stay in the table and are shown nowhere.
_Avoid_: dispatch, feed, updates

**Attribution**:
One article tied to one Company Profile, with the Confidence that it is about that company. An
article is stored once whoever it is about; an Attribution is what says it is about somebody,
and exists only where the matcher scored the pair above zero. See `docs/adr/0022`.
_Avoid_: news item, match, link

**Feed**:
A syndication document a publisher offers for software to read, such as Techmeme's RSS, which
News reads articles from. Never a synonym for News or for a Source. See `docs/adr/0015`.
_Avoid_: provider, river, stream

**History search**:
News's other path: a search of the last two years of Hacker News for one Company Profile, run
once ever, the first News run that sees it, and capped per run — plus one re-run of its own-site
half for a Profile covered before the news rule existed. Every article it finds is kept, and
scored against that Profile alone. See `docs/adr/0018`, `docs/adr/0022` and `docs/adr/0024`.
_Avoid_: backfill, lookup

**Own-site post**:
A post the history search found on a Company Profile's own domain, so written by the company
about itself. Shown only when it is news — an announcement that something happened — and stored
but hidden when it is an essay, an opinion piece or a tutorial. See `docs/adr/0024`.
_Avoid_: blog post, content, thought leadership

**Confidence**:
How sure News is that an article is about the Company Profile it is attributed to, from 0 to 1.
Every pair is scored and every score is counted in the run log; a pair above zero is stored, and
only those at or above the display threshold are shown. See `docs/adr/0010` and `docs/adr/0022`.
_Avoid_: relevance, score, match quality

**Open role**:
A posting a company's own job board lists as open, or a posting in the monthly Hacker News
"Who is hiring?" thread. Stated by the board or by the company itself, never inferred. An
internship is an Open role the board or its title calls one. Part of the Catalogue: the same
rows for every User. A board is read only where a company's own site links it — never from a
board name guessed at its own — and a thread posting is attached only to a Company Profile the
Catalogue already holds, never used to create one. A posting the board, or the latest thread,
stops listing is closed rather than deleted. See `docs/adr/0029` and `docs/adr/0037`. Shown on a
card's Roles tab, as a "Hiring" badge on the Deck and the Watchlist, and behind the Watchlist's
"Hiring now" and "Internships" filters.
_Avoid_: job, vacancy, opening, listing

**Job board**:
The Ashby, Greenhouse or Lever board one Company Profile's own site links to, and which its Open
roles are read from. One per Company Profile, and only ever one a page of theirs stated. See
`docs/adr/0029`.
_Avoid_: ATS, careers page, jobs page

**Relevance**:
How strongly one Event relates to one reader's Watchlist, computed fresh on every Diary read and
stored nowhere — no migration, no column, and never an Attendance. Four tiers: **confirmed** when
a Kept company has a stored Attendance, **possible** when the Event's title, link, venue or slug
names a Kept company but no Attendance is stated, **loose** when an attending company (Kept or
not) is in a Sector the reader cares about, and **none** when nothing above holds. Per Ticket
#457, one Event gets the single strongest tier that applies. Where a user has Kept companies, the
default Diary view shows confirmed and possible Events soonest first, and hides loosely linked
and unrelated ones behind a reveal control that also names how many are there and applies a
5-per-day-per-tier cap.
_Avoid_: score, ranking, priority

**Diary**:
The calendar of startup Events in the reader's area, ranked by relevance to that reader's Keeps.
It leaves out earnings calls and public-company media events, and always shows an Event a Kept
company attends (confirmed tier). The default view shows only Events with a confirmed or possible
relevance, and hides loosely linked and other Events unless the reader chooses to see them.
_Avoid_: calendar, agenda

**Event**:
A startup event with a name, date, location and link, and the start time its Source stated where
it stated one. The date and the time are both the Event's own local clock, never converted to the
reader's zone: an Event in Austin at 4pm shows 4:00 PM. Exists independently of any company;
companies may attend it. One Event is one entry in the Diary and one row on an Events tab,
however many Sources listed it — see Listing below and `docs/adr/0033`.
_Avoid_: meetup, conference

**Listing**:
One Source's own `events` row for an Event: what that Source called it, where and when it said it
was, and the page it linked. An Event two Sources both list has two Listings, and one Source
listing it under two URLs gives two as well; the rows are never merged, and the Listings of an
Event are the rows `resolveEvents` joins by canonical page, or by start, title and venue. A
reader is shown one of them, with a blank field filled from another, the way a dealt card fills
from its Siblings. See `docs/adr/0033`.
_Avoid_: duplicate, copy, entry

**Attendance**:
A Source's own statement that a Company Profile takes part in an Event — hosting it, presenting
at it. Never inferred. An Event attended by a Company Profile the viewing User has Kept is marked
important in their Diary, so the same Event can be important to one User and not another; an Event
with no known Attendance is still shown. An Archived Company Profile's Attendances stay in the
table, name it nowhere and make no Event important, and no new one is written against it; a Kept
company that still has a live Sibling marks its Events as it always did. See `docs/adr/0031`.
_Avoid_: participant, guest, RSVP
