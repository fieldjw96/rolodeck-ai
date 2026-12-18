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
 *
 * Separate from `JOB_BOARD_PROVIDERS` below because these three, and only these three, are
 * boards: each has a `job_boards` row, an endpoint in `boardApiUrl` and a parser in
 * `parseJobBoard`. A function that asks "which board do I fetch" takes this type, so adding a
 * provider that is not a board cannot leave one of them with a case it has no answer for.
 */
export const LINKED_BOARD_PROVIDERS = ["ashby", "greenhouse", "lever"] as const;

export type LinkedBoardProvider = (typeof LINKED_BOARD_PROVIDERS)[number];

/**
 * Every Source an Open role may come from: the three linked boards above, and the monthly
 * Hacker News "Who is hiring?" thread, where a company states in free text that it is hiring.
 * See docs/adr/0037, which amends docs/adr/0029.
 *
 * `hacker-news` writes `job_postings` rows and no `job_boards` row at all: the thread is not one
 * company's board, it is one post per company on somebody else's story, so there is no board to
 * re-check and nothing for `job_boards.board` to hold. A posting of its is attached only to a
 * Company Profile it already matches under docs/adr/0028, and never creates one.
 */
export const JOB_BOARD_PROVIDERS = [
  ...LINKED_BOARD_PROVIDERS,
  "hacker-news",
] as const;

export type JobBoardProvider = (typeof JOB_BOARD_PROVIDERS)[number];

/** The one provider that is the HN thread, named rather than written as a literal twice. */
export const HACKER_NEWS_PROVIDER = "hacker-news" satisfies JobBoardProvider;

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
