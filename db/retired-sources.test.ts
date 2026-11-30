// @vitest-environment node
import { describe, expect, it } from "vitest";

import { SEC_FORM_D_SOURCE } from "../lib/ingest/sec-form-d";
import { SHOW_HN_SOURCE } from "../lib/ingest/show-hn";
import { RETIRED_SOURCES } from "./retired-sources";

/**
 * The list itself, held to the two Source constants rather than to two string literals: a slug
 * renamed in its own parser has to move the list with it, and a third Source added here has to
 * be added on purpose. What `fromLiveSource` then does to each query is held against real
 * Postgres in `db/deck.test.ts`, `db/deck-ranking.test.ts`, `db/coverage.test.ts`,
 * `db/news.test.ts` and `db/team-pages.test.ts`. See docs/adr/0025.
 */
describe("RETIRED_SOURCES", () => {
  it("is exactly SEC Form D and Show HN", () => {
    expect([...RETIRED_SOURCES]).toEqual([SEC_FORM_D_SOURCE, SHOW_HN_SOURCE]);
  });

  it("names the two slugs docs/adr/0025 retires", () => {
    expect([...RETIRED_SOURCES]).toEqual(["sec-form-d", "show-hn"]);
  });
});
