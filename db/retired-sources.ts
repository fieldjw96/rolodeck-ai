import { notInArray } from "drizzle-orm";

import { SEC_FORM_D_SOURCE } from "../lib/ingest/sec-form-d";
import { SHOW_HN_SOURCE } from "../lib/ingest/show-hn";
import { profiles } from "./schema";

/**
 * Which Sources are retired, and the one clause that leaves their rows out.
 *
 * A Retired Source is a Source the pipeline no longer runs. Its Company Profiles stay in the
 * Catalogue — nothing is deleted, and a reader who Kept one still has it on their Watchlist —
 * but the Deck does not deal them, and News and the team-page enrichment do not spend requests
 * on them. See docs/adr/0025 for the decision and CONTEXT.md for the term.
 *
 * This is the only place either slug is listed as retired. Every query that excludes a Retired
 * Source uses `fromLiveSource` and none of them restates a slug, for the same reason
 * `DECK_RANK_WEIGHTS` lives beside the Deck's query and nowhere else: a third Source retired
 * tomorrow is one line here rather than a hunt through four modules.
 */
export const RETIRED_SOURCES = [SEC_FORM_D_SOURCE, SHOW_HN_SOURCE] as const;

/**
 * The row's Source is one the pipeline still runs. Add it to a `where` to leave Retired
 * Sources' Company Profiles out of what that query answers with.
 *
 * In the Deck and in the coverage report's persona Deck it belongs **before** the `sibling_rank`
 * window, not after: a company a live Source also found has to be dealt under that Source's row
 * rather than vanish because its best-ranked Sibling was retired. That is the same rule
 * docs/adr/0024 already gives for a Sibling a Sector exclusion removes.
 */
export const fromLiveSource = notInArray(profiles.source, [
  ...RETIRED_SOURCES,
]);
