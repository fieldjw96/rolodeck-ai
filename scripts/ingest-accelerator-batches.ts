import {
  archiveExitedCompanies,
  exitedNames,
  persistProfiles,
} from "../db/ingest";
import { closeIngestDb, getIngestDb } from "../db/ingest-connection";
import type { IngestRejection, ProfileInput } from "../db/profile-input";
import { summariseAcceleratorSource } from "../lib/ingest/accelerator-run";
import { createAcceleratorClient } from "../lib/ingest/accelerator-fetch";
import { AFORE_SOURCE, parseAforePortfolio } from "../lib/ingest/afore";
import {
  ANGELPAD_SOURCE,
  parseAngelPadPortfolio,
} from "../lib/ingest/angelpad";
import { describeFailure } from "../lib/ingest/driver-error";
import {
  combineSourceRuns,
  describeEmptySources,
  emptySources,
  type SourceRun,
} from "../lib/ingest/multi-source-run";
import { PEAR_SOURCE, parsePearPortfolio } from "../lib/ingest/pear";
import {
  toProfileProvenance,
  type ProfileAttribution,
} from "../lib/ingest/scraped-profile";
import type { SectorFallthrough } from "../lib/ingest/sector";
import { parseSkyDeckBatch, SKYDECK_SOURCE } from "../lib/ingest/skydeck";
import {
  parseSouthParkCommonsCompanies,
  SOUTH_PARK_COMMONS_SOURCE,
} from "../lib/ingest/south-park-commons";

/**
 * The operator entry point for the accelerator and fund batch pages Ticket #50, Ticket #401 and
 * Ticket #403 kept. Everything worth testing lives in `lib/ingest/`; this file is argv in,
 * stdout out, and an exit code — the same split `scripts/ingest-sec-form-d.ts` makes.
 *
 * On demand only. It is not in `npm test` and not in CI: it makes real requests to five live
 * sites and writes real rows as the ingest role.
 *
 *     ROLODECK_INGEST_DATABASE_URL=... npm run ingest:accelerators
 *
 * `robots.txt`, checked before any fixture was captured:
 *
 * - South Park Commons: `Allow: /`, and `/companies/` is not one of the paths it disallows
 *   (`/investor-newsletter/`, `/members`, `/summer-26-demo-faire`, `/s26-demo-faire`,
 *   `/shareyourstory`, `/new-york`, `/san-francisco`). Note `/s26-demo-faire` is disallowed —
 *   South Park Commons does run a page that lists one batch by name, and this Source
 *   deliberately does not fetch it.
 * - AngelPad: `Disallow:` (empty) for every client but `AhrefsBot`, which is refused
 *   entirely. `/portfolio/` is unrestricted.
 * - Pear VC, checked 30 Nov 2026 per Ticket #401: `User-agent: *` with an empty `Disallow:`
 *   and a `Crawl-delay: 10`. `/companies/` is unrestricted; the ten-second delay does not
 *   change anything here, since this Source still fetches that one page once a run, same as
 *   the others.
 * - Afore Capital: `www.afore.vc/robots.txt` is an empty file — nothing disallowed, for any
 *   client. This run makes exactly one request to `www.afore.vc`: `/portfolio` itself, never
 *   the `?6e013cc4_page=N` pagination Finsweet's own CMS Load widget calls client-side, which
 *   returns the same hundred server-rendered entries this Source already has (see `afore.ts`).
 * - Berkeley SkyDeck, checked 12 Dec 2026 per Ticket #536: `skydeck.berkeley.edu/robots.txt`
 *   disallows only `/wp-admin/` (with `/wp-admin/admin-ajax.php` allowed), so every `/batchN/`
 *   page this Source fetches is unrestricted. `skydeck.berkeley.edu/terms-of-use` is a 404, so
 *   no terms restrict automated access either. This run makes exactly seven requests to
 *   `skydeck.berkeley.edu`, one per batch page — never the portfolio page, the Algolia index,
 *   or SkyDeck's Consider-powered jobs board.
 * - HF0 and Alchemist: see below — both were dropped before their `robots.txt` mattered.
 *
 * HF0 and Alchemist are not here. HF0 publishes no company roster anywhere on its site — its
 * only pages are `/`, `/facts`, `/team`, `/thesis` and `/apply`, and `/facts` states aggregate
 * metrics per batch and never a company's name. Alchemist's portfolio page ships its grid
 * empty, with an HTML comment on the container reading "Items will be populated via
 * JavaScript" — client-rendered, exactly the Ticket's `ycombinator.com/companies` case, and its
 * only other pages (the flagship program page, the home page) are marketing copy and FAQs with
 * no company list at all. Both are dropped and named here rather than shipping a parser that
 * returns nothing and reports fine.
 *
 * Known limitation: a company already present under `sec-form-d` or `show-hn` is not matched
 * here. `persistProfiles`'s natural key is `(source, name_key)` — `source` is part
 * of the key by design (docs/adr/0008), specifically so two Sources describing the same
 * company do not collide and silently overwrite each other's `sector`, `stage` and
 * provenance. That ADR names the resulting cost directly: "a company found by two Sources is
 * two cards in the Deck until some later Ticket takes that on." Reconciling two Sources'
 * accounts of one company is entity resolution — it needs a rule for which field wins — and
 * ADR 0008 is explicit that this is not a thing to decide inside a single source's write path.
 * This Source is exactly the overlap case: South Park Commons, AngelPad, Pear VC and Afore all
 * pick from companies that may already have a `sec-form-d` or `show-hn` Profile — or each
 * other's: Ticket #401 measured Pear's own overlap with `ycombinator` directly (about 10% by 30
 * Nov 2026: 24 by name, 17 by domain), and Afore's `askjo.ai` and YC's "jo" are the same company
 * (Ticket #403's own notes) — and running this script deals the Deck a second card for those.
 * Left for the later Ticket ADR 0008 already points to (see also Ticket #399, cross-Source
 * dedupe), not solved here.
 *
 * Exits non-zero when any Source wrote nothing, even if the others wrote rows: a scraper whose
 * selectors have gone stale returns zero rows and reports success, and summing every Source's
 * counts before checking would let three healthy runs hide one dead one. See
 * `lib/ingest/multi-source-run.ts`.
 */

type Batch = {
  readonly source: string;
  readonly url: string;
  readonly parse: (
    html: string,
    capture: { sourceUrl: string; capturedAt: string },
  ) => {
    readonly profiles: readonly {
      readonly input: ProfileInput;
      readonly attribution: ProfileAttribution;
    }[];
    readonly rejections: readonly IngestRejection[];
    readonly fallthrough: SectorFallthrough;
  };
};

const BATCHES: readonly Batch[] = [
  {
    source: SOUTH_PARK_COMMONS_SOURCE,
    url: "https://www.southparkcommons.com/companies/",
    parse: parseSouthParkCommonsCompanies,
  },
  {
    source: ANGELPAD_SOURCE,
    url: "https://angelpad.com/portfolio/",
    parse: parseAngelPadPortfolio,
  },
  {
    source: PEAR_SOURCE,
    url: "https://pear.vc/companies/",
    parse: parsePearPortfolio,
  },
  {
    source: AFORE_SOURCE,
    url: "https://www.afore.vc/portfolio",
    parse: parseAforePortfolio,
  },
  // Batches 16 through 22 of Berkeley SkyDeck's own Demo Day pages, all seven writing the one
  // Source `berkeley-skydeck` (Ticket #536). Batches 14 and 15 list no companies in
  // server-rendered HTML, and `/batch23/` was a 404 when checked 12 Dec 2026, so neither is
  // here; a later batch is a later Ticket. `combineSourceRuns` in `main` below is what lets
  // seven entries here share one judgement rather than seven.
  ...[16, 17, 18, 19, 20, 21, 22].map((batch): Batch => ({
    source: SKYDECK_SOURCE,
    url: `https://skydeck.berkeley.edu/batch${batch}/`,
    parse: parseSkyDeckBatch,
  })),
];

async function main(): Promise<void> {
  const client = createAcceleratorClient();
  const db = await getIngestDb();
  const capturedAt = new Date().toISOString().slice(0, 10);

  const runs: SourceRun[] = [];

  for (const batch of BATCHES) {
    const page = await client.get(batch.url);
    const parsed = batch.parse(page.html, {
      sourceUrl: page.sourceUrl,
      capturedAt,
    });

    const report = await persistProfiles(db, {
      source: batch.source,
      candidates: parsed.profiles.map((profile) => ({
        input: profile.input,
        provenance: toProfileProvenance(profile.attribution),
      })),
    });

    // The companies this page now states have exited, archived where the Catalogue already held
    // them and never inserted. After `persistProfiles`, which ends by assigning `company_id`,
    // because archiving reaches every Sibling of a Company. See docs/adr/0031.
    const archived = await archiveExitedCompanies(db, {
      source: batch.source,
      names: exitedNames(parsed.rejections),
    });

    console.log(
      summariseAcceleratorSource(
        batch.source,
        parsed.rejections,
        parsed.fallthrough,
        report,
        archived,
      ),
    );
    runs.push({ source: batch.source, report });
  }

  const empty = emptySources(combineSourceRuns(runs));

  if (empty.length > 0) {
    throw new Error(describeEmptySources(empty, "Profiles"));
  }
}

main()
  .catch((error: unknown) => {
    console.error(describeFailure(error));
    process.exitCode = 1;
  })
  .finally(closeIngestDb);
