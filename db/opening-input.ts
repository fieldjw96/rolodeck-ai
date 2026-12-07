import { z } from "zod";

import { isBayArea } from "../lib/location/bay-area";
import { httpUrlSchema } from "../lib/zod/http-url";
import { issueField } from "../lib/zod/issues";
import type { IngestRejection } from "./profile-input";

/**
 * An Open role, as the vocabulary of CONTEXT.md has it: a posting a company's own job board
 * lists as open. This is the one shared boundary every board parser writes through, the
 * counterpart to `profileInputSchema` and `eventInputSchema`. See docs/adr/0029.
 *
 * Three providers publish three different shapes, so each parser in `lib/ingest/job-postings.ts`
 * reads its own payload its own way and then validates against this. Per CLAUDE.md, scraped data
 * is hostile: a board that changes shape is rejected here naming the field, rather than letting
 * an `undefined` reach Postgres.
 */

/**
 * The three applicant tracking systems whose job boards publish a documented, unauthenticated
 * JSON list of a company's open postings. Not a guess at which ATS a company uses: a board is
 * read only where the company's own site links one. See docs/adr/0029.
 */
export const JOB_BOARD_PROVIDERS = ["ashby", "greenhouse", "lever"] as const;

export type JobBoardProvider = (typeof JOB_BOARD_PROVIDERS)[number];

/**
 * What the last check of a board found: `ok` for a board that answered, `gone` for one that
 * answered 404. There is no third value for "we have not looked", because a `job_boards` row
 * exists only once a board has been found and checked; `profiles.board_sought_at` is what says
 * a company's site has been read at all.
 */
export const JOB_BOARD_STATUSES = ["ok", "gone"] as const;

export type JobBoardStatus = (typeof JOB_BOARD_STATUSES)[number];

/**
 * How a board describes the shape of a posting, normalised to one closed list so the UI Ticket
 * has something fixed to read.
 *
 * `unknown` is the honest answer, the way Sector's `other` and Stage's `not-stated` are: the
 * Greenhouse job board API states no employment type at all, and Ashby or Lever may state one
 * this list has never seen. It is never a guess — a posting whose board says nothing about its
 * type is `unknown` even where its title reads like a full-time job.
 */
export const EMPLOYMENT_TYPES = [
  "full-time",
  "part-time",
  "internship",
  "contract",
  "temporary",
  "unknown",
] as const;

export type EmploymentType = (typeof EMPLOYMENT_TYPES)[number];

/**
 * The titles that make a posting an internship whatever its board says about employment type.
 * Sentry's board is the case this exists for: "Software Engineer, Intern (Summer 2027)" is
 * published with `employmentType: "FullTime"`, and a first-year reading the Catalogue wants it.
 *
 * Exported so `lib/ingest/job-postings.ts`'s tests can name the rule rather than restate it.
 */
export const INTERNSHIP_TITLE = /\b(intern|internship|co-?op)\b/i;

const nonBlankString = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, {
    message: "must not be blank",
  });

/**
 * What a board states about one open posting. Only what a board states: `is_internship` and
 * `is_bay_area` are derived below rather than taken, so there is one rule for each and no way
 * for a parser to supply its own.
 */
const statedSchema = z.strictObject({
  provider: z.enum(JOB_BOARD_PROVIDERS),
  /**
   * The board's own identifier for the posting, and half of what the write path is idempotent
   * on. Ashby has no stable id separate from its posting URL, so for that provider this is the
   * `jobUrl`; see `lib/ingest/job-postings.ts`.
   */
  externalId: nonBlankString,
  title: nonBlankString,
  /** As the board wrote it — "San Francisco, California", "Remote". Null where it states none. */
  location: nonBlankString.nullable(),
  employmentType: z.enum(EMPLOYMENT_TYPES),
  // http(s) only, for the reason `profileInputSchema` gives for `website`: the Open roles UI
  // Ticket renders this as a link, and a scraped `javascript:` URL must not survive to become
  // one. The check constraint on the column says the same thing to anything that reaches
  // Postgres another way. See `lib/zod/http-url.ts` for the hostile-character rejection Ticket
  // #481 added.
  url: httpUrlSchema,
  /**
   * When the board says the posting was published, or null where it states nothing. A Date
   * rather than a string: each provider states it its own way — an ISO instant, an offset
   * timestamp, milliseconds since the epoch — and `z.date()` refuses an Invalid Date, so a
   * field that has changed shape is a rejection naming `postedAt` rather than a null row.
   */
  postedAt: z.date().nullable(),
});

/**
 * One Open role, with the two derived tags added. The derivation is inside the boundary rather
 * than beside it so that nothing can write a posting whose tags disagree with its own fields:
 *
 * - `isInternship` is what the board says, or what the title says. See `INTERNSHIP_TITLE`.
 * - `isBayArea` is `isBayArea` from `lib/location/bay-area.ts` on the location text, the same
 *   function the Deck ranks a Company Profile's own location with, so "is this in the Bay Area"
 *   has one answer in this codebase and not two.
 */
export const jobPostingInputSchema = statedSchema.transform((stated) => ({
  ...stated,
  isInternship:
    stated.employmentType === "internship" ||
    INTERNSHIP_TITLE.test(stated.title),
  isBayArea: isBayArea(stated.location),
}));

export type JobPostingInput = z.infer<typeof jobPostingInputSchema>;

export type JobPostingInputResult =
  | { readonly success: true; readonly data: JobPostingInput }
  | { readonly success: false; readonly rejection: IngestRejection };

/** Parses a raw, untrusted posting, reporting the first offending field. See `parseEventInput`. */
export function parseJobPostingInput(raw: unknown): JobPostingInputResult {
  const result = jobPostingInputSchema.safeParse(raw);

  if (result.success) {
    return { success: true, data: result.data };
  }

  // A failed safeParse always carries at least one issue.
  const issue = result.error.issues[0]!;
  return {
    success: false,
    rejection: { field: issueField(issue), reason: issue.message, raw },
  };
}
