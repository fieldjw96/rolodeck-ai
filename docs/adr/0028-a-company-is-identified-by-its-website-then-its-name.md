---
status: accepted
amends: 0024
---

# A company is identified by its website, then by its name

docs/adr/0024 made the Siblings of a Company Profile the rows sharing its `name_key`, and that
is the whole of what a company was. Measured on 30 November 2026 against the Sources about to
land, the key is wrong in both directions.

It misses companies. Pear states "Cambio AI" and YC states "Cambio", both at `cambio.ai`; YC's
"ProhostAI" and Pear's "Prohost AI" are one company at `prohost.ai`; Afore's entry for
`askjo.ai` is YC's "jo". Two cards in the Deck, two entries on the Watchlist, News split across
both.

It merges strangers, which is worse. YC's "Camber" is `camber.health` in New York; Pear's
"Camber" is `cambercloud.com`. One `name_key`, two companies — and under docs/adr/0024 a Keep on
either answers for both, one inherits the other's News, and the dealt card can fill its blank
`website` from a company it has nothing to do with. "Glide", "Elevate", "Contrast", "Flip" and
"Nimble" are the same story.

So identity moves off the name and onto `profiles.company_id`: **the Siblings of a Company
Profile are the rows sharing its `company_id`**, assigned by the rules below. A name alone no
longer makes two rows one company, and a shared website does even when the names differ by a
suffix.

## The rules

`resolveCompanies` in `lib/ingest/company-identity.ts` is the whole of it, as a pure function
over `{ id, name, nameKey, websiteHost, location, founderNames }`. It joins rows with a
union-find, in this order:

1. **A platform host is not an identity.** A `websiteHost` on `NON_COMPANY_HOSTS` — the Sources'
   own sites, `linkedin.com`, `x.com`, `github.com`, a `*.vercel.app`, a `*.notion.site` — is
   read as no host at all. A Source that links its own directory page instead of a company's
   site states nothing about which company this is, and treating `pear.vc` as an identity would
   make one company out of a whole portfolio.
2. **The same website host and compatible names are the same company.** Two names are compatible
   when their reduced forms are equal or one is a prefix of the other; the reduced form is
   `name_key` with spaces, punctuation and a trailing `ai`, `labs`, `inc`, `hq`, `co` or
   `technologies` removed. "Cambio AI" reduces to "cambio", which is YC's "Cambio".
3. **The same website host and incompatible names are not.** Pear's "Fieldbook" carries
   `flexport.com` because Flexport acquired it, and so does YC's "Flexport": one host, two
   companies, one of which no longer exists on its own. Not joined, and reported as `probable`
   with the reason `same-host-different-name`, because a human should look rather than a rule
   guess.
4. **Two different hosts are never the same company**, whatever the names say. This is the rule
   that un-merges "Camber", and it outranks the name entirely. It holds of a whole group and not
   merely of a pair: a row stating no website that a third Source lists as "Camber" too would
   otherwise be joined to `camber.health` and to `cambercloud.com` in turn, each pair passing rule
   5 on its own, and the two companies would be one again through it. So the union refuses any
   join that would put two hosts in one group, a row the name matches at two different hosts is
   joined to neither, and the pair is reported as `probable` with the reason
   `same-name-ambiguous-host`. Two rows that both state no website are unaffected: they are
   namesakes with nothing to contradict, and rule 5 still joins them.
5. **The same `name_key` with at most one host stated** is joined when the first comma-separated
   field of both locations is the same city, or the two share a Founder name by `nameKeyOf`
   equality, or either location is null. Where both locations are stated and differ and no
   Founder is shared, they are not joined and the pair is reported as `probable` with the reason
   `same-name-different-city`. This is docs/adr/0024's old behaviour, narrowed: a company nobody
   stated a website for is still identified by its name, but two namesakes in two cities are two
   companies.

Fuzzy matching stays out, as docs/adr/0008 left it: no edit distance, no embeddings, nothing
beyond the prefix rule above. `resolveCompanies` is deterministic — the same rows in any order
give the same groups — because the report, the assignment and the tests all have to agree about
what a company is.

`db/company-identity.ts`'s `assignCompanyIds` reads every Company Profile, runs those rules, and
in one transaction gives each group one `companies` row and writes `company_id` onto every
member. A group that already mostly holds one id keeps it, the lowest `companies.id` breaking a
tie, so running it twice updates nothing; `persistProfiles` calls it after every write, so a new
Profile never reaches a reader without a `company_id`.

## What is unchanged

**The write key is still `(source, name_key)`.** docs/adr/0008 is kept exactly as it stands: each
Source keeps its own row, its own per-field provenance and its own idempotence, and ingest is
still a single upsert per record. `company_id` is a column assigned after the write, never part
of the key, so no Source's re-run depends on the identity rules having been right.

**The rows are still not merged, and physical merging was considered and rejected again.** Swipes
point at `profile_id`, so do News Attributions and Attendances, and provenance is per Source;
merging would mean rewriting every one of those and choosing which Source's value for each field
is the company's, which is the decision docs/adr/0008 deliberately did not take and docs/adr/0024
declined a second time. Nothing here deletes a row or moves a swipe.

**The Siblings fill rule is unchanged**: the dealt card's own value wins, and only a blank is
filled from a Sibling, newest first. It now reaches the right Siblings, which is the point.

**The newest decision across Siblings still counts.** A Keep or a Pass on any Sibling answers for
the company, and the newest of them is the one that counts, exactly as docs/adr/0024 says. What
changes is which rows that sentence is about.

**docs/adr/0025 is untouched.** A retired Sibling is still a Sibling, now by `company_id`: it is
left out of the Deck, stays on a Watchlist that Kept it, and still fills a blank field.

## The widening of docs/adr/0013

`rolodeck_ingest` gains exactly this much: `SELECT, INSERT` on `companies`, and
`UPDATE (company_id)` on `profiles`. No `DELETE` and no `TRUNCATE` anywhere, no `UPDATE` on
`companies` at all — a `companies` row is an identity with no fields to correct — and no second
database credential in Actions. `db/testing/ingest-role-check.sql` is updated to the ten tables
the role may now reach and fails the tests if it reaches anything more. That is the amendment
docs/adr/0013 asks for before the role grows.

## Consequences

`profiles.website_host` is a generated stored column: the host of `website`, lower-cased, scheme
and path and query and fragment removed, a leading `www.` stripped, null when `website` is null.
It is generated rather than computed in TypeScript for the reason `name_key` is — the value the
identity rules read cannot disagree with the website the row carries — and it replaces the
ad-hoc expression `readCatalogueHealth` in `db/coverage.ts` was reducing a website with, so the
Catalogue is described one way.

Every reader that collapsed Siblings on `name_key` now does it on `company_id`: `db/deck.ts`,
`db/news.ts`, `db/events.ts`, `db/coverage.ts` and
`lib/ingest/measure-profile-duplicates.ts`. Events ingest still matches an attendee string to
`profiles.name_key`, which is a different question — what a Source called a company — and is out
of scope here.

The dealt card gains `sources`: the distinct Source of every Sibling in its `company_id`, shown
on the Company tab as "Listed by: Pear VC, Y Combinator". A company three Sources found reads as
better founded than one a single list carries, and until now the collapse hid exactly that.

`npm run report:duplicates` prints what the rules did against a real database: group counts by
the rule that joined them, the Source pairs that overlap, and every `probable` pair with both
names, both hosts, both Sources and the reason. It runs as `rolodeck_ingest` inside a read-only
transaction and writes nothing.
