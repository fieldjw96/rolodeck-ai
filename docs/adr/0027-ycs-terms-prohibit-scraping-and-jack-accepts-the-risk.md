---
status: accepted
---

# Y Combinator's Terms prohibit scraping, and Jack accepts the risk

The `ycombinator` Source holds about 6,000 of the Catalogue's ~7,300 Company Profiles. Its code
checks YC's `robots.txt`, but nothing in the repo recorded YC's Terms, which prohibit scraping,
until now. This ADR records that reading and the decision it forced, so that no future Run
"fixes" the Source by deleting it, and no Run widens it without seeing the condition.

## What Y Combinator's Terms say

Quoted verbatim from https://www.ycombinator.com/legal, as fetched on 30 Nov 2026:

> Except as expressly authorized by Y Combinator, you agree not to modify, copy, frame, scrape, rent, lease, loan, sell, distribute or create derivative works based on the Site or the Site Content, in whole or in part…

and

> In connection with your use of the Site you will not engage in or use any data mining, robots, scraping or similar data gathering or extraction methods.

Both are unambiguous: scraping is prohibited except where YC expressly authorizes it, and
Rolodeck has no such authorization.

## The decision

**Jack accepts the risk, for Rolodeck specifically, on 30 Nov 2026.** Rolodeck is a free,
non-commercial tool built for Berkeley Haas students: it shows each company's facts and links
every Company Profile back to its own YC page rather than reproducing or reselling YC's content.
"YC accept the risk," in Jack's own words. The decision is scoped to this Source, in this
product, under the mitigations below; it is not a general license to scrape a site whose Terms
forbid it.

## The mitigations

Each of these is a rule a later Run must keep, not a description of what the code happens to do
today:

1. **At most one request a second to `www.ycombinator.com`, and no more than the existing
   per-run cap.** The rate limit and the cap (`MAX_PAGES_PER_RUN` in `lib/ingest/yc-sitemap.ts`)
   are not raised without a new ADR.
2. **The identifying `User-Agent` `rolodeck-ai (+https://github.com/fieldjw96/rolodeck-ai)`,
   never a browser's.** Every request this Source sends says plainly what it is.
3. **Only public `/companies/<slug>` pages and the companies sitemap.** Never
   `/companies?*`, never Bookface, never a Work at a Startup application page, never any
   signed-in page, and never any YC API. `lib/ingest/yc-fetch.ts`'s `createYcClient` refuses
   any other YC URL before it is fetched.
4. **A takedown or objection from YC is honoured the same day.** The ingest workflow
   (`.github/workflows/ingest-ycombinator.yml`) is disabled, and the Source is frozen, within
   the day Jack learns of it.
5. **Freeze means stopping fetches while keeping rows already stored.** It does not mean
   deleting the Company Profiles the Source already wrote. If YC instead asks for removal,
   that is a new decision and needs its own ADR, the way `docs/adr/0025` and `docs/adr/0031`
   record a Source being retired.

## Considered Options

**Ask YC first.** The Terms leave room for it ("except as expressly authorized by Y
Combinator"), and asking is the least adversarial path. Rejected because it conflates a risk
decision with a dependency on YC's reply: a "no," or silence, would stall the product on a
question this ADR can answer today without it. Nothing here forecloses asking later, and a
"no" from YC is handled the same as an unprompted objection — mitigation 4.

**Freeze the Source now, before any objection.** The safest option, and reversible in the
sense mitigation 5 describes. Rejected because the `ycombinator` Source is roughly two-thirds
of the Catalogue; freezing it pre-emptively, for a risk Jack has decided to accept, would gut
the product's own value rather than manage the risk.

**Drop the Source entirely.** Rejected for the same reason freezing now was, and more final:
dropping would also mean deleting the rows, the parser and the fixtures, which is the one
thing mitigation 5 is written to avoid even under an actual objection.

## Consequences

The `ycombinator` Source keeps running under the mitigations above. The code change this ADR
requires is the URL guard in `lib/ingest/yc-fetch.ts`, so that a Run cannot widen the Source's
reach by passing it a URL outside `/companies/<slug>` without that being refused before any
request is sent. A Ticket that wants to fetch more of YC's site — Bookface, the directory
pages, an API — needs a new ADR, not a larger allowlist slipped into this one.
