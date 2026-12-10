// @vitest-environment node
import { describe, expect, it } from "vitest";

import { PITCH } from "./labels";
import { PITCHES_END, PITCHES_PER_DAY, PITCHES_START } from "./pitches";
import { buildScoutPrompt } from "./prompt";

/**
 * Ticket #498 review: the Scout prompt the backup workflow sends to Claude must be
 * `buildScoutPrompt`, ported word for word from foreman's own `src/prompt.ts`, not a
 * hand-written approximation in the workflow YAML. These tests pin the properties a drift
 * between the two copies would break: the repo and date are interpolated, the Pitch markers
 * and count match `lib/foreman/pitches.ts`'s own constants, and the `gh issue list` the Scout
 * is told to run reads the same `pitch` label the apply step files under.
 */

describe("buildScoutPrompt", () => {
  const prompt = buildScoutPrompt("fieldjw96/rolodeck-ai", "2026-12-07");

  it("names the repo and today's Pacific date", () => {
    expect(prompt).toContain(
      "You are the Scout for fieldjw96/rolodeck-ai. Your job today, 2026-12-07, is to propose exactly 3",
    );
  });

  it("tells the Scout to read past Pitches by the pitch label", () => {
    expect(prompt).toContain(
      `gh issue list --repo fieldjw96/rolodeck-ai --label ${PITCH} --state all --limit 100 --json number,title,state,stateReason,labels`,
    );
  });

  it("reads open issues and merged pull requests before pitching", () => {
    expect(prompt).toContain(
      "gh issue list --repo fieldjw96/rolodeck-ai --state open --limit 100",
    );
    expect(prompt).toContain(
      "gh pr list --repo fieldjw96/rolodeck-ai --state merged --limit 30",
    );
  });

  it("ends with the exact markers and count parsePitches expects", () => {
    expect(prompt).toContain(PITCHES_START);
    expect(prompt).toContain(PITCHES_END);
    expect(prompt.indexOf(PITCHES_START)).toBeLessThan(
      prompt.indexOf(PITCHES_END),
    );
    expect(prompt).toContain(
      `Exactly ${PITCHES_PER_DAY}. Anything else is discarded and nothing reaches Jack today.`,
    );
  });

  it("says the Scout changes nothing", () => {
    expect(prompt).toContain(
      "You change nothing: no files, no issues, no comments.",
    );
    expect(prompt).toContain(
      "You are in a read-only checkout of the repo's main branch on local disk.",
    );
  });
});
