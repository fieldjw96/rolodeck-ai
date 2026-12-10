/**
 * Ticket #498: the backup rule for `.github/workflows/cloud-foreman-scout.yml`.
 *
 * The laptop Foreman keeps running unchanged, and this cloud workflow is a backup for the
 * Monday and Thursday Pitch batch it files, for the days the laptop is off. The two are
 * coordinated only through GitHub — the Pitch issues and their marker comments — so before
 * this workflow spends anything running the Scout, it has to answer one question: did a Pitch
 * already land today (Pacific)? If one did, there is nothing to back up and this exits without
 * starting Claude or touching any older Pitch.
 *
 * The decision itself (`alreadyFiledToday`) is a pure function in `lib/foreman/pitches.ts` and
 * is unit-tested there; this file is only the GitHub-fetching edge, the same split
 * `scripts/check-ingest-freshness.ts` uses for `lib/ingest/freshness.ts`.
 *
 * It also emits the Scout's prompt, built by `buildScoutPrompt` (ported word for word from
 * foreman's own `src/prompt.ts` in `lib/foreman/prompt.ts`) for the workflow's `scout` step to
 * read as a step output, the same way `scripts/cloud-foreman-build.ts`'s `pick` command hands
 * the laptop's own `buildPrompt` to its build step. Computed here regardless of whether a Pitch
 * was already filed today: this step already knows the repo and the Pacific date, and the
 * `scout` step that reads it runs only when `already_filed` is false anyway.
 */

import { appendFileSync } from "node:fs";

import { z } from "zod";

import { parseEnv } from "../lib/env/parse-env";
import {
  alreadyFiledToday,
  PITCH,
  type PitchIssue,
} from "../lib/foreman/pitches";
import { formatOutputs } from "../lib/foreman/outputs";
import { buildScoutPrompt } from "../lib/foreman/prompt";

const environmentSchema = z.object({
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/, {
    error: "must be owner/name, as GitHub Actions sets it",
  }),
  GITHUB_API_URL: z.url().default("https://api.github.com"),
  /** The Pacific calendar date the hour-gate step computed, so both steps agree on "today". */
  PACIFIC_DATE: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "must be YYYY-MM-DD" }),
  GITHUB_OUTPUT: z.string().min(1),
});

/** The slice of the environment `fetchPitchIssues` needs, so `cloud-foreman-scout-apply.ts`'s own (differently shaped) environment can reuse it without importing this file's full schema. */
export type GitHubAccess = {
  GITHUB_TOKEN: string;
  GITHUB_REPOSITORY: string;
  GITHUB_API_URL: string;
};

const issueSchema = z.object({
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  body: z.string().nullable(),
  created_at: z.iso.datetime({ offset: true }),
  /** Present on pull requests, which this endpoint also returns. */
  pull_request: z.unknown().optional(),
});

const issuesPageSchema = z.array(issueSchema);

function labelNames(labels: z.infer<typeof issueSchema>["labels"]): string[] {
  return labels.map((label) =>
    typeof label === "string" ? label : label.name,
  );
}

/**
 * Every issue labelled `pitch`, regardless of state. A Pitch is usually closed within a batch
 * or two, so a few pages comfortably covers "was one filed today" without needing every Pitch
 * this repo has ever had.
 */
export async function fetchPitchIssues(
  environment: GitHubAccess,
): Promise<PitchIssue[]> {
  const perPage = 100;
  const maxPages = 5;
  const issues: PitchIssue[] = [];

  for (let page = 1; page <= maxPages; page += 1) {
    const url =
      `${environment.GITHUB_API_URL}/repos/${environment.GITHUB_REPOSITORY}/issues` +
      `?labels=${encodeURIComponent(PITCH)}&state=all&per_page=${perPage}&page=${page}` +
      `&sort=created&direction=desc`;

    const response = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${environment.GITHUB_TOKEN}`,
        "x-github-api-version": "2022-11-28",
      },
    });

    if (!response.ok) {
      throw new Error(
        `GitHub returned ${response.status} listing pitch issues: ${(await response.text()).slice(0, 400)}`,
      );
    }

    const page_ = issuesPageSchema.parse(await response.json());
    for (const issue of page_) {
      if (issue.pull_request !== undefined) continue;
      issues.push({
        labels: labelNames(issue.labels),
        body: issue.body ?? "",
        createdAt: issue.created_at,
      });
    }

    if (page_.length < perPage) break;
  }

  return issues;
}

async function main(): Promise<void> {
  const environment = parseEnv(
    environmentSchema,
    {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      PACIFIC_DATE: process.env.PACIFIC_DATE,
      GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
      ...(process.env.GITHUB_API_URL === undefined
        ? {}
        : { GITHUB_API_URL: process.env.GITHUB_API_URL }),
    },
    "The cloud Scout's already-filed-today check",
  );

  const issues = await fetchPitchIssues(environment);
  const filed = alreadyFiledToday(issues, environment.PACIFIC_DATE);

  console.log(
    filed
      ? `A Pitch was already filed today (${environment.PACIFIC_DATE} Pacific); the cloud Scout will not run.`
      : `No Pitch has been filed today (${environment.PACIFIC_DATE} Pacific) among ${issues.length} pitch-labelled issue(s); the cloud Scout will run.`,
  );

  appendFileSync(
    environment.GITHUB_OUTPUT,
    formatOutputs({
      already_filed: String(filed),
      prompt: buildScoutPrompt(
        environment.GITHUB_REPOSITORY,
        environment.PACIFIC_DATE,
      ),
    }),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
