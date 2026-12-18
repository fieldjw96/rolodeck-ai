import { z } from "zod";

import {
  parseJobPostingInput,
  type EmploymentType,
  type LinkedBoardProvider,
  type JobPostingInput,
} from "../../db/opening-input";
import type { IngestRejection } from "../../db/profile-input";

/**
 * Reading one company's open postings out of its board's own JSON. Three providers, three
 * shapes, one output: a `JobPostingInput` per listed posting, or a rejection naming the field
 * that stopped it. Pure — `job-board-fetch.ts` does the fetching — and tested offline against
 * the captures in `db/fixtures/job-board-<provider>-<board>.json`. See docs/adr/0029.
 *
 * Each provider's documented endpoint, its documentation and its `robots.txt` position are in
 * docs/ingest.md's "Open roles"; the URLs themselves are built in `job-board-fetch.ts`.
 *
 * Per CLAUDE.md, scraped data is hostile. Every schema below is strict about the fields a
 * posting cannot be read without — its title, its URL, its identifier — so a board that changes
 * shape fails naming the field rather than storing a row with a blank title. Fields a board
 * legitimately omits are optional, and one bad posting costs that posting and not the board.
 */

export type JobPostingRejection = IngestRejection;

export type JobBoardParseResult =
  | {
      readonly success: true;
      readonly postings: readonly JobPostingInput[];
      readonly rejections: readonly JobPostingRejection[];
    }
  | { readonly success: false; readonly rejection: JobPostingRejection };

/** What a provider's parser produces per posting, before the shared boundary sees it. */
type StatedPosting = {
  readonly provider: LinkedBoardProvider;
  readonly externalId: unknown;
  readonly title: unknown;
  readonly location: string | null;
  readonly employmentType: EmploymentType;
  readonly url: unknown;
  readonly postedAt: Date | null;
};

/**
 * A board's whole response having the wrong shape is one rejection naming the field, because
 * nothing in it can be trusted; a single posting having it is one rejection and the rest are
 * kept. Same split every Source here makes.
 */
function rejectionOf(error: z.ZodError, raw: unknown): JobPostingRejection {
  const issue = error.issues[0]!;
  return {
    field: issue.path.map(String).join(".") || "(root)",
    reason: issue.message,
    raw,
  };
}

/** Null for a board that states no date, an Invalid Date for one whose date cannot be read. */
function dateFrom(value: string | number | null | undefined): Date | null {
  return value === null || value === undefined ? null : new Date(value);
}

/** A location a board states as an empty string is a location it does not state. */
function locationFrom(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Ashby: `GET https://api.ashbyhq.com/posting-api/job-board/<board>`.
 *
 * `isListed: false` is a posting the board holds but does not publish — Ashby's own private
 * postings — so it is not an Open role and is dropped rather than rejected.
 *
 * `external_id` is the `jobUrl` rather than `id`: Ashby's `id` is the posting's own identifier
 * and the Ticket names the URL, which is stable for as long as the posting is.
 */
const ashbySchema = z.object({
  jobs: z.array(
    z.looseObject({
      title: z.string(),
      jobUrl: z.string(),
      isListed: z.boolean(),
      employmentType: z.string(),
      location: z.string().nullish(),
      publishedAt: z.string().nullish(),
    }),
  ),
});

/**
 * Ashby's own employment types, as its public job posting API states them. Anything else — a
 * type Ashby adds tomorrow — is `unknown`, which is what that value is for: it says the board
 * stated something this code does not recognise, and the title rule in `jobPostingInputSchema`
 * still catches an internship published under it.
 */
const ASHBY_EMPLOYMENT_TYPES: Readonly<Record<string, EmploymentType>> = {
  FullTime: "full-time",
  PartTime: "part-time",
  Intern: "internship",
  Contract: "contract",
  Temporary: "temporary",
};

/**
 * Greenhouse: `GET https://boards-api.greenhouse.io/v1/boards/<board>/jobs`.
 *
 * The response states no employment type at all, so every posting is `unknown` — honestly, not
 * as a guess. `posted_at` is `updated_at`, the only date the list carries.
 */
const greenhouseSchema = z.object({
  jobs: z.array(
    z.looseObject({
      id: z.number(),
      title: z.string(),
      absolute_url: z.string(),
      updated_at: z.string().nullish(),
      location: z.looseObject({ name: z.string().nullish() }).nullish(),
    }),
  ),
});

/**
 * Lever: `GET https://api.lever.co/v0/postings/<board>?mode=json`.
 *
 * A bare array rather than an object with a `jobs` key. `createdAt` is milliseconds since the
 * epoch, and the commitment is free text a company types, so it is matched case-insensitively
 * against the names of the types and is `unknown` where it names none.
 */
const leverSchema = z.array(
  z.looseObject({
    id: z.string(),
    text: z.string(),
    hostedUrl: z.string(),
    createdAt: z.number().nullish(),
    categories: z
      .looseObject({
        commitment: z.string().nullish(),
        location: z.string().nullish(),
      })
      .nullish(),
  }),
);

/**
 * The commitments Lever boards state, as the words a company actually types into one. Matched
 * on a normalised form — lower-cased, spaces and underscores read as hyphens — so "Full Time",
 * "full-time" and "FULL_TIME" are one answer.
 */
const LEVER_COMMITMENTS: Readonly<Record<string, EmploymentType>> = {
  "full-time": "full-time",
  "part-time": "part-time",
  intern: "internship",
  internship: "internship",
  contract: "contract",
  contractor: "contract",
  temporary: "temporary",
  temp: "temporary",
};

function leverEmploymentType(
  commitment: string | null | undefined,
): EmploymentType {
  const key = (commitment ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");

  return LEVER_COMMITMENTS[key] ?? "unknown";
}

/**
 * Every Open role one board's response states, plus a rejection per posting that could not be
 * read. A response whose own shape is wrong is the `success: false` case: the board has changed
 * and nothing in it should be stored.
 */
export function parseJobBoard(
  provider: LinkedBoardProvider,
  body: unknown,
): JobBoardParseResult {
  let stated: readonly StatedPosting[];

  if (provider === "ashby") {
    const parsed = ashbySchema.safeParse(body);
    if (!parsed.success) {
      return { success: false, rejection: rejectionOf(parsed.error, body) };
    }

    stated = parsed.data.jobs
      .filter((job) => job.isListed)
      .map((job) => ({
        provider,
        externalId: job.jobUrl,
        title: job.title,
        location: locationFrom(job.location),
        employmentType:
          ASHBY_EMPLOYMENT_TYPES[job.employmentType] ?? ("unknown" as const),
        url: job.jobUrl,
        postedAt: dateFrom(job.publishedAt),
      }));
  } else if (provider === "greenhouse") {
    const parsed = greenhouseSchema.safeParse(body);
    if (!parsed.success) {
      return { success: false, rejection: rejectionOf(parsed.error, body) };
    }

    stated = parsed.data.jobs.map((job) => ({
      provider,
      externalId: String(job.id),
      title: job.title,
      location: locationFrom(job.location?.name),
      employmentType: "unknown" as const,
      url: job.absolute_url,
      postedAt: dateFrom(job.updated_at),
    }));
  } else {
    const parsed = leverSchema.safeParse(body);
    if (!parsed.success) {
      return { success: false, rejection: rejectionOf(parsed.error, body) };
    }

    stated = parsed.data.map((job) => ({
      provider,
      externalId: job.id,
      title: job.text,
      location: locationFrom(job.categories?.location),
      employmentType: leverEmploymentType(job.categories?.commitment),
      url: job.hostedUrl,
      postedAt: dateFrom(job.createdAt),
    }));
  }

  const postings: JobPostingInput[] = [];
  const rejections: JobPostingRejection[] = [];

  for (const posting of stated) {
    const result = parseJobPostingInput(posting);

    if (result.success) {
      postings.push(result.data);
    } else {
      rejections.push(result.rejection);
    }
  }

  return { success: true, postings, rejections };
}
