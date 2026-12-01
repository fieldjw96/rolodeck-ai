---
status: accepted
amended-by: 0033
---

# A curated cross-host event list may be an events Source

The Diary's events Sources are Techmeme's conference feed and four named Luma calendars. The
rule the calendars were admitted under has never been written down anywhere but a comment, and
on 2026-11-30 Jack approved a Source that does not satisfy it. So this ADR does two things: it
gives that rule a home, and it records the one amendment to it.

## The rule, as it stood

**A Luma calendar may be an events Source when it is a _named_ Bay Area calendar whose Events
state an `organizer` that is a company.** Discovery pages are rejected.

All three clauses do work:

- **Named**, because Luma's city discovery pages, its search, and anything else that enumerates
  calendars are a general crawl by another name. One calendar whose address someone wrote down
  is a document; a page that lists calendars is the first step of a crawler.
- **Bay Area**, because the Deck is Bay Area startups, and a calendar of Nairobi meetups states
  attendance for companies nobody here has Kept. `luma.com/genai-collective` and
  `luma.com/aihouse` are both large and both company-hosted, and both were rejected on exactly
  this: the first lists Manassas, Nairobi, Harare and Kuala Lumpur, and the second is Seattle's
  Pier 70.
- **A company `organizer`**, because Attendance is a Source's own statement and is never
  inferred (CONTEXT.md). A calendar whose Events state only people, or only a community that is
  not a company, states no attendance however many Events it lists.

That rule lived only in the comment on `LUMA_CALENDARS` in `lib/ingest/luma-calendar.ts`. This
ADR is now its home, and that comment cites this file rather than restating it.

## The amendment

**One curated list per city, published by a named community that is not Luma, may also be an
events Source.** Cerebral Valley's `https://cerebralvalley.ai/events/san-francisco` is the
first, and is `lib/ingest/cerebral-valley.ts`.

Why it is worth an exception. Every Luma calendar is one community's own list, which is why the
`organizer` clause works there: the calendar's Events are the ones that community is putting
on. Cerebral Valley publishes the opposite thing — a curated, cross-host list of what is on in
the Bay Area over roughly the next thirty hours, naming Events on Luma, Eventbrite, Meetup and
AWS alike. Measured on 2026-11-30 it held 20 Events: 15 on luma.com, 2 on builder.aws.com, 2 on
meetup.com and 1 on eventbrite.com. It is the densest daily statement of what is happening, and
it satisfies neither the "named Luma calendar" clause nor the `organizer` clause, because it
names no organizer at all.

It is allowed on four conditions, each of which is a line of code and a test rather than an
intention:

1. **It is fetched as one page.** One request, to one city's list, through the same client every
   other Source uses. Cerebral Valley publishes other cities and an `/events` index; neither is
   in scope, and the index in particular is a discovery page, which the rule above still
   rejects. `CEREBRAL_VALLEY_SF_URL` is that one page, and a test holds it to that path.
2. **Only Bay Area Events are kept.** The list is one city's page and still states a locality
   per Event, so the locality is what is judged, through `isBayArea` — the product's one
   criterion. An Event whose `addressLocality` is not a Bay Area city is rejected naming
   `location.address.addressLocality`. An Event that states no locality at all fails the same
   way: on a list covering several cities, "cannot tell" has to mean "not kept" for this
   condition to be worth anything. An online Event is kept, as `ONLINE_EVENT_LOCATION`, because
   it states no venue rather than a venue far away — the same choice the Luma calendars already
   make.
3. **Attendance comes only from hosts stated on the Event's own luma.com page**, fetched at one
   request a second — the rate `lib/ingest/throttle.ts` already imposes per host — and at most
   `CV_HOST_PAGES_PER_RUN` of them, which is 20, a run. The list states no organizer, so without
   this the Source would be Events and nothing else; each luma.com Event page does state its
   hosts, and that is a statement Luma published rather than an inference. Twenty is "all of
   today's, with headroom" against a list of about twenty Events, and it is a cap rather than a
   target: a list that suddenly held two hundred Events reads twenty and says so.
4. **An Event whose URL is on any host other than `luma.com` is stored without Attendance, and
   its URL is never fetched.** Eventbrite's and Meetup's terms prohibit automated access. This
   is written as a filter on the URL before anything is requested, in `lumaEventUrls`, so the
   set of URLs a run will ask for is a value a test can read; `lib/ingest/cerebral-valley-run.ts`
   is that function's home, and the committed list fixture names eventbrite, meetup and
   builder.aws.com URLs precisely so the test is about the real page.

Condition 3 is also where the amendment stays honest about Attendance. A Luma host is a user
account, and most of them are named people rather than companies — the five hosts of the Event
captured as `db/fixtures/luma-event-ok50sw32.html` are five named people, four stating a company
website. So a host becomes an attendee exactly two ways, and `matchHostsToProfiles` in
`lib/ingest/luma-event-hosts.ts` is the whole of it:

- **(a)** its website host equals a Company Profile's website host. The strong rule, immune to
  namesakes, and what lets a person hosting stand for the company whose site they gave.
- **(b)** it states no website, and its name key equals a Company Profile's `name_key` whose
  website is null. Both halves have to state nothing.

A host whose name matches a Profile while the websites do not agree is **not** an attendee; it
is counted as `host_website_mismatch` and dropped, which is the measure of how often a name-only
match would have invented an Attendance. The attendee string handed to `persistEvents` is the
matched Profile's own `name`, so the existing `name_key` match at write time finds exactly that
Profile. Cerebral Valley itself is never an attendee at an Event on its own list.

Expect a handful of Attendances a day: across the 15 luma pages on 2026-11-30 there were 50
hosts, 23 stating a website, and about one matching a Company Profile. The Events are the yield;
the Attendance is a bonus the rule above would otherwise forbid entirely.

## This is not a precedent for crawling

One page, one city, one named publisher, and a bounded set of Event pages on one other host
whose `robots.txt` allows them. Everything that makes it bounded is a constant or a predicate
with a test on it, and a second curated list — another city, another publisher — is a change to
this ADR rather than an application of it.

The robots positions, re-checked with `curl` on 2026-11-30 before either capture:

- `cerebralvalley.ai/robots.txt`: the `User-agent: *` group allows `/` and disallows `/auth/`,
  `/api/`, `/profile/create`, `/events/~/`, `/showcase/~/`, `/*.json$`, and URLs carrying any of
  a list of query parameters. `/events/san-francisco` is none of them, and it is the one path
  this Source requests. `cerebralvalley.ai/terms` is a 404: there are no terms of use beyond
  that file.
- `luma.com/robots.txt`: unchanged from what `lib/ingest/luma-calendar.ts` already records. The
  only group is `User-agent: Googlebot`, disallowing `/social-share`, `/in/`, `/company/` and
  `/session-*`. There is no `User-agent: *` group, so nothing is disallowed to this project's
  client, and an Event's own `/<slug>` page would be allowed even under Googlebot's rules.

## Considered and rejected

- **Luma's city discovery pages.** They would give the same breadth with no second fetch and no
  matching rule, and they are rejected for the reason the original rule gives: a page that
  enumerates calendars is the first step of a crawl, and the whole shape of this Source's
  politeness is that nothing it reads was discovered by it. Still rejected, unchanged.
- **Reading the Eventbrite and Meetup Event pages.** Four of the twenty Events on the captured
  list, and their pages state hosts the same way Luma's do. Rejected on their terms, which
  prohibit automated access. This is not a judgement about the quality of the data; it is that
  the data is not ours to read, and condition 4 is written so that no later change makes the
  request by accident.
- **Inferring Attendance from an Event's title or description.** The list's `description` often
  names the hosting companies in prose — "Akkar, OMNI Ventures and OPTIM will host…". Reading it
  would roughly triple the Attendances and would be exactly the inference CONTEXT.md rules out,
  with no Source standing behind it.
- **De-duplicating an Event this Source and a Luma calendar both list.** Out of scope here, and
  the cost `lib/ingest/luma-calendar.ts` accepted for two calendars cross-listing one Event:
  `persistEvents` is idempotent on `(source, external_id)`, the Source differs, so it was two
  Events in the Diary. **Decided since, by docs/adr/0033**, which amends this bullet and nothing
  else here: the rows are still two, and the Diary and the Events tab show one Event. Reconciling
  two Sources' accounts of one thing was its own decision, and that ADR is it; see docs/adr/0008
  and Ticket #424.

## What this amends

This ADR amends the rule stated in the `LUMA_CALENDARS` comment, which it now holds. It does not
disturb docs/adr/0008 (ingest is idempotent on the Source and a key), docs/adr/0019 (an Event
and its Attendances are Catalogue and nobody owns them), docs/adr/0013 (ingest connects as
`rolodeck_ingest`) or docs/adr/0025 (a Retired Source's Profiles stay in the Catalogue, and are
deliberately still matched here: a reader who Kept one still has it).
