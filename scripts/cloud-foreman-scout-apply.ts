/**
 * Ticket #498: the plain step that follows the cloud Scout in
 * `.github/workflows/cloud-foreman-scout.yml`.
 *
 * The Scout (`anthropics/claude-code-action@v1`, running Foreman's own Scout prompt) changes
 * nothing itself: it reads the repo and ends its reply with exactly three Pitches between
 * `<<<PITCHES` and `PITCHES>>>`, the same marker the laptop Foreman's Scout uses. A Run's own
 * say-so that it filed three well-formed Pitches is the kind of claim this system never
 * trusts; a parse that either succeeds or does not is. This file reads the action's execution
 * log, finds the Scout's final answer, and hands it to `parsePitches` — ported unchanged from
 * `fieldjw96/foreman`'s `src/scout.ts` into `lib/foreman/pitches.ts` — then files and expires
 * through the GitHub API exactly as `tick.ts`'s `settleScout` does on the laptop.
 *
 * A Scout that produced no valid batch files nothing and leaves older Pitches open: this exits
 * 0 either way, because "the backup had nothing to add today" is not a failure of the workflow.
 *
 * The already-filed-today check in `cloud-foreman-scout-check.ts` runs before the Scout starts,
 * not at the moment of filing, and the Scout can take many minutes to read the repo. If the
 * laptop Foreman starts its own Scout late, it can still be filing its batch while this one is
 * reading — the gap the issue's own notes ask about. This re-checks the same signal
 * immediately before writing, which narrows that window from "the length of a Scout run" to
 * "the moment between the recheck and the first `POST`": not provably zero, since the two hosts
 * share no lock, but short enough that only an almost-exact tie between two Scouts would still
 * land both batches.
 */

import { appendFileSync, readFileSync } from "node:fs";

import { z } from "zod";

import { parseEnv } from "../lib/env/parse-env";
import {
  EXPIRED_COMMENT,
  PITCH,
  alreadyFiledToday,
  expiredPitches,
  parsePitches,
  pitchBody,
  pitchTitle,
  type OpenPitch,
  type Pitch,
} from "../lib/foreman/pitches";
import {
  fetchPitchIssues,
  type GitHubAccess,
} from "./cloud-foreman-scout-check";

const environmentSchema = z.object({
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_REPOSITORY: z.string().regex(/^[^/]+\/[^/]+$/, {
    error: "must be owner/name, as GitHub Actions sets it",
  }),
  GITHUB_API_URL: z.url().default("https://api.github.com"),
  /** The Pacific calendar date the hour-gate step computed; what today's Pitches are filed under. */
  PACIFIC_DATE: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "must be YYYY-MM-DD" }),
  /** `anthropics/claude-code-action@v1`'s `execution_file` output. Empty if the step never ran or crashed before writing one. */
  EXECUTION_FILE: z.string().default(""),
  GITHUB_OUTPUT: z.string().min(1),
});

type Environment = z.infer<typeof environmentSchema>;

/**
 * The Scout's final reply text, read from the action's execution log.
 *
 * `claude-code-action` writes the whole conversation as a JSON array of Claude Agent SDK
 * messages; the one with `type: "result"` and `subtype: "success"` carries the model's last
 * answer in its own `result` field. Anything else — no file, an unparsable file, no successful
 * result message — means the Scout did not produce an answer to parse, which is reported the
 * same way a malformed one is: file nothing.
 */
export function readScoutReply(executionFile: string): string {
  if (executionFile === "") return "";

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(executionFile, "utf8"));
  } catch (err) {
    console.log(
      `  could not read the Scout's execution file: ${(err as Error).message}`,
    );
    return "";
  }

  const resultMessageSchema = z.object({
    type: z.literal("result"),
    subtype: z.string(),
    is_error: z.boolean().default(false),
    result: z.string().optional(),
  });

  const messages = z.array(z.unknown()).parse(raw);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const parsed = resultMessageSchema.safeParse(messages[i]);
    if (!parsed.success) continue;
    if (parsed.data.subtype !== "success" || parsed.data.is_error) {
      console.log(
        `  the Scout's run did not succeed (subtype ${parsed.data.subtype})`,
      );
      return "";
    }
    return parsed.data.result ?? "";
  }

  console.log("  the Scout's execution file has no result message");
  return "";
}

async function callGitHub(
  environment: Environment,
  route: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await fetch(`${environment.GITHUB_API_URL}${route}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${environment.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      ...(init.body === undefined
        ? {}
        : { "content-type": "application/json" }),
    },
  });

  if (!response.ok) {
    throw new Error(
      `GitHub returned ${response.status} for ${init.method ?? "GET"} ${route}: ${(await response.text()).slice(0, 400)}`,
    );
  }

  return response.status === 204 ? undefined : response.json();
}

const openPitchesSchema = z.array(
  z.object({
    number: z.number(),
    labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
    created_at: z.iso.datetime({ offset: true }),
  }),
);

export async function fetchOpenPitches(
  environment: Environment,
): Promise<OpenPitch[]> {
  const raw = openPitchesSchema.parse(
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/issues?labels=${encodeURIComponent(PITCH)}&state=open&per_page=100`,
    ),
  );
  return raw.map((issue) => ({
    number: issue.number,
    labels: issue.labels.map((label) =>
      typeof label === "string" ? label : label.name,
    ),
    createdAt: issue.created_at,
  }));
}

async function expireOldPitches(
  environment: Environment,
  today: string,
): Promise<number> {
  const open = await fetchOpenPitches(environment);
  const expired = expiredPitches(open, today);

  for (const number of expired) {
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/issues/${number}/comments`,
      {
        method: "POST",
        body: JSON.stringify({ body: EXPIRED_COMMENT }),
      },
    );
    await callGitHub(
      environment,
      `/repos/${environment.GITHUB_REPOSITORY}/issues/${number}`,
      {
        method: "PATCH",
        body: JSON.stringify({ state: "closed", state_reason: "not_planned" }),
      },
    );
    console.log(`  expired undecided Pitch #${number}`);
  }

  return expired.length;
}

const createdIssueSchema = z.object({ number: z.number() });

async function fileNewPitches(
  environment: Environment,
  pitches: Pitch[],
  today: string,
): Promise<void> {
  for (const pitch of pitches) {
    const created = createdIssueSchema.parse(
      await callGitHub(
        environment,
        `/repos/${environment.GITHUB_REPOSITORY}/issues`,
        {
          method: "POST",
          body: JSON.stringify({
            title: pitchTitle(pitch),
            body: pitchBody(pitch, today),
            labels: [PITCH],
          }),
        },
      ),
    );
    console.log(`  filed Pitch #${created.number}: ${pitch.title}`);
  }
}

/**
 * The recheck this file's own top comment describes: a Pitch may have landed on GitHub while
 * the Scout was reading the repo. Filing on top of it would double the day's batch, so this
 * asks the same question `cloud-foreman-scout-check.ts` asked before the Scout started, right
 * before writing anything.
 */
export async function wouldDuplicateToday(
  environment: GitHubAccess,
  today: string,
): Promise<boolean> {
  return alreadyFiledToday(await fetchPitchIssues(environment), today);
}

async function main(): Promise<void> {
  const environment = parseEnv(
    environmentSchema,
    {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      PACIFIC_DATE: process.env.PACIFIC_DATE,
      EXECUTION_FILE: process.env.EXECUTION_FILE ?? "",
      GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
      ...(process.env.GITHUB_API_URL === undefined
        ? {}
        : { GITHUB_API_URL: process.env.GITHUB_API_URL }),
    },
    "The cloud Scout's apply step",
  );

  const reply = readScoutReply(environment.EXECUTION_FILE);
  const parsed = parsePitches(reply);

  if (!parsed.ok) {
    console.log(
      `Filed nothing: ${parsed.reason}. Older Pitches are left open.`,
    );
    appendFileSync(environment.GITHUB_OUTPUT, "filed=0\nexpired=0\n");
    return;
  }

  if (await wouldDuplicateToday(environment, environment.PACIFIC_DATE)) {
    console.log(
      `A Pitch was filed on GitHub while the Scout was running; filing nothing to avoid a second batch today.`,
    );
    appendFileSync(environment.GITHUB_OUTPUT, "filed=0\nexpired=0\n");
    return;
  }

  const expiredCount = await expireOldPitches(
    environment,
    environment.PACIFIC_DATE,
  );
  await fileNewPitches(environment, parsed.pitches, environment.PACIFIC_DATE);

  appendFileSync(
    environment.GITHUB_OUTPUT,
    `filed=${parsed.pitches.length}\nexpired=${expiredCount}\n`,
  );
  console.log(
    `Filed ${parsed.pitches.length} Pitch(es) and expired ${expiredCount} older one(s).`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
