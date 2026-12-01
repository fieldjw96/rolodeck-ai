// @vitest-environment node
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SOURCE_LABELS, sourceLabel, sourceLabels } from "./source-labels";

/**
 * The directories a Source slug is ever declared in: the ingest modules that export one, and the
 * scripts that run them. Read from disk rather than imported, so a Source added without a label
 * fails here instead of reaching a card as a slug.
 */
const DIRECTORIES = ["../../lib/ingest", "../../scripts"] as const;

/** `export const X_SOURCE = "slug"`, and the `source: "slug"` of each Luma calendar. */
const SLUG_PATTERNS = [
  /_SOURCE\s*=\s*"([a-z0-9-]+)"/g,
  /\bsource:\s*"([a-z0-9-]+)"/g,
] as const;

async function declaredSlugs(): Promise<string[]> {
  const slugs = new Set<string>();

  for (const directory of DIRECTORIES) {
    const path = fileURLToPath(new URL(directory, import.meta.url));

    for (const name of await readdir(path)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) {
        continue;
      }

      const text = await readFile(`${path}/${name}`, "utf8");

      for (const pattern of SLUG_PATTERNS) {
        for (const match of text.matchAll(pattern)) {
          slugs.add(match[1]!);
        }
      }
    }
  }

  return [...slugs].sort();
}

describe("SOURCE_LABELS", () => {
  it("has a label for every Source slug declared in the repo", async () => {
    const slugs = await declaredSlugs();

    // A guard on the scan itself: a regex that stopped matching would otherwise make this test
    // pass by finding nothing at all.
    expect(slugs).toContain("ycombinator");
    expect(slugs).toContain("a16z-speedrun");
    expect(slugs).toContain("luma-bond-ai-sf");
    expect(slugs.length).toBeGreaterThan(8);

    expect(slugs.filter((slug) => SOURCE_LABELS[slug] === undefined)).toEqual(
      [],
    );
  });

  it("reads an unknown slug as itself rather than as nothing", () => {
    expect(sourceLabel("some-new-list")).toBe("some-new-list");
  });

  it("names every Source that found a company, in label order", () => {
    expect(sourceLabels(["ycombinator", "pear"])).toEqual([
      "Pear VC",
      "Y Combinator",
    ]);
    // `a16z speedrun` is lower case, and sorts by its letters rather than after every capital.
    expect(sourceLabels(["ycombinator", "a16z-speedrun"])).toEqual([
      "a16z speedrun",
      "Y Combinator",
    ]);
  });
});
