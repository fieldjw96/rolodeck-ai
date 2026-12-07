import { z } from "zod";

import { httpUrlSchema } from "../lib/zod/http-url";
import { issueField } from "../lib/zod/issues";
import { NOT_STATED_STAGE } from "./not-stated-stage";
import { SECTOR_LABELS as SECTOR_LABEL_TEXT } from "./sector-labels";
import { STAGE_LABELS as STAGE_LABEL_TEXT } from "./stage-labels";

export { NOT_STATED_STAGE };

/**
 * The funding stages a Source can state or a pipeline can derive, and so the ones an owner can
 * state a preference for. Named and closed rather than a free string, so a source's own
 * spelling ("Series A", "series_a") cannot fragment the Deck's notion of stage.
 */
export const STATED_STAGE_VALUES = [
  "pre-seed",
  "seed",
  "series-a",
  "series-b-plus",
  "growth",
] as const;

/**
 * The fixed set of values a Company Profile's `stage` can hold. `not-stated` is deliberate, for
 * the reason `SECTOR_VALUES` carries `other`: ingest must be able to place every row, and a
 * visible `not-stated` is honest where a silent guess is not — or where throwing away a company
 * that is provably raising, for want of one derived field, is no answer at all. See
 * docs/adr/0015.
 *
 * Position in this array carries no meaning. `db/deck.ts` ranks a stage with `inArray`, a set
 * membership test, and never compares two stages as more or less advanced; the one place that
 * does, `lib/ingest/stage.ts`, keeps its own ladder.
 */
export const STAGE_VALUES = [...STATED_STAGE_VALUES, NOT_STATED_STAGE] as const;

export const stageSchema = z.enum(STAGE_VALUES);

export type Stage = z.infer<typeof stageSchema>;

/**
 * The words each Stage reads as, next to `STAGE_VALUES`, so a User reads "Series B+" rather
 * than `series-b-plus`. The stored value and the API shape are unchanged; this is display
 * text only. Typed against `Stage` so a value added to `STAGE_VALUES` without a label here
 * fails `npm run typecheck` rather than rendering blank. See docs/adr/0015 for `not-stated`.
 */
export const STAGE_LABELS: Record<Stage, string> = STAGE_LABEL_TEXT;

/**
 * A stage an owner can prefer. `not-stated` is not one: it says a Source was silent, not what
 * a company is, so a User Profile preferring it would rank companies by what we failed to learn.
 */
export const statedStageSchema = z.enum(STATED_STAGE_VALUES, {
  error: (issue) =>
    `must be one of the stated Stage values, not ${JSON.stringify(issue.input)}`,
});

export type StatedStage = z.infer<typeof statedStageSchema>;

/**
 * The controlled vocabulary a Company Profile's `sector` is ranked against. Closed for the
 * same reason `Stage` is: a source's own spelling — "Artificial Intelligence" next to "Machine
 * Learning", "SaaS" next to "Enterprise Software" — cannot be allowed to fragment what ranking
 * against a stated preference means. `other` is deliberate: ingest must be able to place every
 * row, and a visible `other` is honest where a silent mis-map is not. See CONTEXT.md.
 */
export const SECTOR_VALUES = [
  "ai-ml",
  "developer-tools",
  "data-infrastructure",
  "saas-enterprise",
  "fintech",
  "health-bio",
  "security",
  "hardware-robotics",
  "climate-energy",
  "consumer-marketplace",
  "vertical-saas",
  "other",
] as const;

export const sectorSchema = z.enum(SECTOR_VALUES, {
  // The default enum message lists the valid options but not what was actually sent; naming
  // the offending value here is what lets a rejection be diagnosed from the log line alone.
  error: (issue) =>
    `must be one of the controlled Sector values, not ${JSON.stringify(issue.input)}`,
});

export type Sector = z.infer<typeof sectorSchema>;

/**
 * The words each Sector reads as, next to `SECTOR_VALUES`, so a User reads "Enterprise SaaS"
 * rather than `saas-enterprise`. The stored value and the API shape are unchanged; this is
 * display text only. Typed against `Sector` so a value added to `SECTOR_VALUES` without a
 * label here fails `npm run typecheck` rather than rendering blank.
 */
export const SECTOR_LABELS: Record<Sector, string> = SECTOR_LABEL_TEXT;

/**
 * The one shared boundary schema for anything that produces a Profile: scraper, seed loader,
 * and future enrichment all validate against this before a value reaches Postgres. Per
 * CLAUDE.md, scraped data is hostile, so a source that changes shape must fail loudly here,
 * naming the field, rather than let an `undefined` propagate into a Profile.
 */
const nonBlankString = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, {
    message: "must not be blank",
  });

/**
 * Restricted to http(s) rather than any URL scheme z.url() would otherwise accept, so a
 * scraped `javascript:` or `data:` value is rejected here instead of surviving as a link, and —
 * per Ticket #481 — rejected outright, naming the field, if it carries a zero-width, bidi,
 * Unicode tag or control character. See `lib/zod/http-url.ts`.
 */
const httpUrl = httpUrlSchema;

/**
 * One person a Source states is behind the company, as the Source stated them. Only the name
 * is required: a founder with no stated role, an empty biography, or no links is still a
 * founder. Stripe's founders have no biography at all, and one of Tailornova's reads exactly
 * "Retired"; both are stored as stated.
 *
 * There is no email address and there will not be. No Source states one, and deriving one
 * from a name and a domain would be a guess presented as a fact about a real person.
 */
export const founderSchema = z.strictObject({
  name: nonBlankString,
  role: nonBlankString.optional(),
  bio: nonBlankString.optional(),
  linkedin: httpUrl.optional(),
  twitter: httpUrl.optional(),
});

export type Founder = z.infer<typeof founderSchema>;

/**
 * Never empty. "Nobody stated this" and "this company has no founders" are different claims
 * and only the first is ever true of a Source, so a Source that states no founders leaves the
 * field absent, and the column null, rather than writing `[]`.
 */
export const founderListSchema = z.array(founderSchema).min(1);

/**
 * The company's own links beyond `website`. At least one: a Source that states none leaves the
 * field absent, and the column null, for the same reason `founderListSchema` is never empty.
 *
 * `sourcePage` is different in kind from the other three: it is not a link the company itself
 * states, but the Source's own public page about the company — what lets a Company Profile link
 * back to where it was read from. A Source that states one, and nothing else, still satisfies
 * the refine below: a page about the company is itself a link worth keeping.
 */
export const companyLinksSchema = z
  .strictObject({
    linkedin: httpUrl.optional(),
    twitter: httpUrl.optional(),
    github: httpUrl.optional(),
    sourcePage: httpUrl.optional(),
  })
  .refine((links) => Object.values(links).some((url) => url !== undefined), {
    message: "must state at least one link, or be absent",
  });

export type CompanyLinks = z.infer<typeof companyLinksSchema>;

export const profileInputSchema = z.strictObject({
  name: nonBlankString,
  description: nonBlankString,
  sector: sectorSchema,
  stage: stageSchema,
  website: httpUrl.optional(),
  // A human-readable place — "San Francisco, CA" — not a query result to geocode. Optional
  // because not every Source states one; see docs/adr/0002 on not inventing what a Source
  // never said.
  location: nonBlankString.optional(),
  // Optional for the same reason: only a Source that states a team, or links, carries them.
  founders: founderListSchema.optional(),
  links: companyLinksSchema.optional(),
});

export type ProfileInput = z.infer<typeof profileInputSchema>;

/**
 * What crosses the boundary instead of a bare ZodError: which field was wrong, why, and the
 * raw input that failed, so a caller can log or quarantine a rejected source record without
 * depending on Zod's own error shape.
 */
export type IngestRejection = {
  readonly field: string;
  readonly reason: string;
  readonly raw: unknown;
  /**
   * The company's name as the Source stated it, set only where the rejection *is* the Source
   * stating that this company has exited — acquired, public, inactive. Absent on every other
   * rejection, and absent on an exit the page states for a company it does not name, which
   * nothing could look up.
   *
   * A name rather than a flag because this is what the company is found by: a Company Profile
   * already stored under `(source, name_key)` is archived, Siblings included, instead of the
   * exit being only counted. A brand-new exited company is still only a rejection and is never
   * inserted. See docs/adr/0031, `archiveExitedCompanies` in `db/archived.ts`, and Ticket #389,
   * which decided the rejection and left the already-stored rows alone.
   */
  readonly exited?: string;
};

export type ProfileInputResult =
  | { readonly success: true; readonly data: ProfileInput }
  | { readonly success: false; readonly rejection: IngestRejection };

/**
 * Parses a raw, untrusted record against `profileInputSchema`, reporting the first offending
 * field rather than the full ZodError so every ingest path handles one small, typed shape.
 */
export function parseProfileInput(raw: unknown): ProfileInputResult {
  const result = profileInputSchema.safeParse(raw);

  if (result.success) {
    return { success: true, data: result.data };
  }

  // A failed safeParse always carries at least one issue.
  const issue = result.error.issues[0]!;
  return {
    success: false,
    rejection: {
      field: issueField(issue),
      reason: issue.message,
      raw,
    },
  };
}
