---
status: accepted
---

# Y Combinator's Terms Prohibit Scraping, and Jack Accepts the Risk

The `ycombinator` Source holds about 6,000 of the Catalogue's ~7,300 Company Profiles. Its
code checks YC's `robots.txt`, but nothing in the repo records YC's Terms of Service, which
expressly prohibit scraping. Jack has decided to accept that risk for Rolodeck, a free,
non-commercial tool for Berkeley Haas students that shows each company's facts and links back
to its YC page. The decision and its mitigations belong in an ADR so that no future Run
"fixes" the Source by deleting it, and no Run widens it without seeing the condition.

## What Y Combinator's Terms Say

Quoted verbatim from https://www.ycombinator.com/legal as of 2026-11-30:

> Except as expressly authorized by Y Combinator, you agree not to modify, copy, frame,
> scrape, rent, lease, loan, sell, distribute or create derivative works based on the Site or
> the Site Content, in whole or in part…

and

> In connection with your use of the Site you will not engage in or use any data mining,
> robots, scraping or similar data gathering or extraction methods.

The terms are unambiguous: scraping is prohibited except where expressly authorized.
Rolodeck is not expressly authorized.

## The Decision

Jack accepts the risk. The rationale is that Rolodeck is:

- **Free.** No revenue, no business model.
- **Non-commercial.** Built as a tool for Berkeley Haas students to explore startup
  companies.
- **Transparent.** Sends an identifying User-Agent, links back to YC, and stores no private
  data.
- **A small load.** At most one request per second, capped by the ingest scheduler, and
  about 6,200 companies fetched over 25 days. YC publishes a sitemap for the purpose of
  machine discovery.

The student context matters: Rolodeck began as a stress test of an unattended dispatcher
(docs/adr/0001) and is now the product, deployed and used by its author and their peers. It
is not a commercial scraper or a competitor of YC's own services. It reads facts and links
back.

## The Mitigations

The risk is accepted, but managed. These rules must hold:

1. **Rate limit.** At most one request per second to `www.ycombinator.com`, and no more than
   the existing per-run cap of 450 companies. The scheduler, `lib/ingest/yc-fetch.ts` and
   the ingest-ycombinator workflow all enforce this together. Widening the rate requires a
   new ADR.

2. **Honest identity.** Every request carries the identifying User-Agent
   `rolodeck-ai (+https://github.com/fieldjw96/rolodeck-ai)`, never a browser's or any
   other false identity. See `lib/ingest/accelerator-fetch.ts` for the same principle.

3. **Narrow scope.** Only public `/companies/<slug>` pages and the companies sitemap
   (`/companies/sitemap.xml`). Never query strings (`/companies?*`), never Bookface, never
   Work at a Startup application pages, never any signed-in page, and never any YC API.
   `lib/ingest/yc-fetch.ts` refuses URLs with query strings before making any request.

4. **Takedown respected.** A takedown or objection from YC is honoured the same day: the
   ingest workflow is disabled and the Source is frozen. See (5) below for what freeze
   means.

5. **Freeze, not delete.** When a Source is frozen, ingest stops fetching its pages while
   keeping rows already stored, unless YC asks for removal, which then needs its own ADR.
   See docs/adr/0025 for the retired-Source mechanism. The decision to freeze the YC Source
   is not a decision a Run can make; it needs Jack's hand and a new ADR.

The User-Agent and rate limit are tested in `lib/ingest/yc-fetch.test.ts`.

## Considered Options

**Ask Y Combinator first.** YC's Terms allow it: "except as expressly authorized by Y
Combinator" leaves room to ask. Rejected because it conflates a decision about risk with a
gating dependency on YC's reply: a no or no-reply would halt the product without changing
the technical facts or the student context. If YC objects, the decision can be revisited,
and Jack will honour it.

**Freeze the Source now.** The safest option. Rejected because Rolodeck's value is in its
Catalogue, and the YC Source is two-thirds of it today. Freezing now would gut the product
for a risk that is small in a tool that links back to what it reads.

**Drop the Source entirely.** The alternative to freeze. Rejected because freezing is
reversible and dropping is not (without deleting rows), and because freezing gives Jack a
chance to respond if YC objects. Dropping also throws away the parsers and fixtures that
would make re-ingesting later harder than it needs to be.

**Obey `robots.txt` only and do not read the Terms.** Rejected because a source that claims
it is legal to scrape by virtue of a `robots.txt` check is claiming to have read and
understood the license it found there, and must have read the Terms that frame it. The Terms
are not ambiguous. `robots.txt` is a politeness gate; the Terms are the law.

## Consequences

The YC Source stays live and the product keeps its value. YC may object at any time, and if
they do, the ingest workflow is disabled the same day, the Source freezes, and the rows stay
in the Catalogue. A future Ticket can revisit the decision with Jack and open a new ADR. Until
then, the Source keeps its current scope: the ingest-ycombinator workflow, the rate limit,
the User-Agent, and the URL scope are the walls that hold the risk inside. Any Ticket that
wants to widen the Source — to fetch Bookface, to run more often, to use browser headers, or
to query other hosts — must name this ADR and open a new one.
