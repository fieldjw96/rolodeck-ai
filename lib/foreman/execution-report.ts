/**
 * What a cloud build Run says about itself when it opens no pull request.
 *
 * Ticket #524. Runs 48644870153 (#500) and 48648750285 (#501) each ended `"subtype": "success"`
 * with `"permission_denials_count": 3` and no pull request, and the run page said nothing more
 * than that the settle step had put the Ticket back to `status:ready`. The action hides the
 * session's output by design (`show_full_output` defaults to false) and writes it to the file its
 * `execution_file` output names, which nothing read. This reads that file's last `result` entry
 * so the next Run that opens no pull request leaves the same two facts — how it ended and what it
 * was refused — on the run page where they can be read without a rerun.
 *
 * The file holds the whole session, tool inputs and outputs included, so only the result entry's
 * own scalars and its final message are reported, and the message is redacted and truncated. It
 * is written by the action rather than by this repo, so it is parsed through Zod like any other
 * external boundary: a file that changes shape says so instead of reporting `undefined`.
 */

import { z } from "zod";

/** How much of the final message is reported, before an ellipsis. */
export const MAX_FINAL_MESSAGE = 800;

/**
 * Credential shapes, redacted from the final message before it reaches a log.
 *
 * The message is the agent's own last words, so it should hold no secret at all; this is here
 * because "should" is not a guarantee and the run page is public. Each pattern is a shape a
 * credential has rather than a value, because the values are not knowable here.
 */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  // GitHub's own: ghp_, gho_, ghu_, ghs_, ghr_, and the fine-grained github_pat_.
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  // Anthropic API keys and OAuth tokens.
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  // A JWT, which is what an OIDC token looks like.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/** `https://user:secret@host` -> `https://***:***@host`, for any scheme. */
const URL_CREDENTIALS = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/g;

export function redactCredentials(text: string): string {
  let redacted = text.replace(URL_CREDENTIALS, "$1***:***@");
  for (const pattern of CREDENTIAL_PATTERNS) {
    redacted = redacted.replace(pattern, "[redacted]");
  }
  return redacted;
}

/**
 * The SDK's final `result` message, narrowed to the fields worth reporting.
 *
 * Every field is optional: the shape has changed before — `permission_denials` is newer than
 * `permission_denials_count` — and a missing field should cost one line of the report rather
 * than the whole report.
 */
const resultEntrySchema = z.object({
  type: z.literal("result"),
  subtype: z.string().optional(),
  is_error: z.boolean().optional(),
  num_turns: z.number().optional(),
  duration_ms: z.number().optional(),
  permission_denials_count: z.number().optional(),
  permission_denials: z
    .array(z.object({ tool_name: z.string().optional() }))
    .optional(),
  result: z.string().optional(),
});

type ResultEntry = z.infer<typeof resultEntrySchema>;

function formatDuration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds % 60}s`;
}

/** `Bash (2), BashOutput (1)`, in the order the denials happened. */
function formatDenials(
  denials: NonNullable<ResultEntry["permission_denials"]>,
): string {
  const counts = new Map<string, number>();
  for (const denial of denials) {
    const name = denial.tool_name ?? "an unnamed tool";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => `${name} (${count})`).join(", ");
}

function finalMessage(text: string): string {
  const collapsed = redactCredentials(text).replace(/\s+/gu, " ").trim();
  if (collapsed === "") return "the session's final message was empty";
  return collapsed.length > MAX_FINAL_MESSAGE
    ? `${collapsed.slice(0, MAX_FINAL_MESSAGE)}...`
    : collapsed;
}

/**
 * The last `result` entry in the execution output.
 *
 * The last one whose `type` says `result`, not the last one that parses: a field the SDK has
 * changed the type of should be reported as a changed shape, not quietly skipped in favour of an
 * earlier message describing a different part of the session.
 */
function lastResultEntry(
  entries: unknown[],
): { found: ResultEntry } | { problem: string } | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const isResult =
      typeof entry === "object" &&
      entry !== null &&
      (entry as { type?: unknown }).type === "result";
    if (!isResult) continue;
    const parsed = resultEntrySchema.safeParse(entry);
    return parsed.success
      ? { found: parsed.data }
      : {
          problem: `The Claude execution output's result message is not the shape this reads (${parsed.error.issues
            .map(
              (issue) =>
                `${issue.path.join(".") || "(root)"}: ${issue.message}`,
            )
            .join("; ")}).`,
        };
  }
  return null;
}

/**
 * Lines describing how the session ended, for a job summary and the job log.
 *
 * `raw` is the contents of the action's `execution_file`. Returns at least one line always: a
 * report that cannot be made is itself worth reading, because "the action exposed no execution
 * output" and "the session was denied three tool calls" are different failures.
 */
export function summariseExecution(raw: string | null): string[] {
  if (raw === null || raw.trim() === "") {
    return [
      "The Claude step left no execution output to read, so how the session ended is not recorded.",
    ];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return [
      `The Claude execution output could not be parsed as JSON (${error instanceof Error ? error.message : "unknown error"}).`,
    ];
  }
  if (!Array.isArray(parsed)) {
    return [
      "The Claude execution output was not a JSON array of messages, so its result could not be read.",
    ];
  }

  const entry = lastResultEntry(parsed);
  if (entry === null) {
    return [
      `The Claude execution output holds no result message in its ${parsed.length} entries, so the session did not finish.`,
    ];
  }
  if (!("found" in entry)) return [entry.problem];
  const result = entry.found;

  const lines: string[] = [];
  const ending = [
    result.subtype === undefined ? null : `\`${result.subtype}\``,
    result.is_error === undefined ? null : `is_error \`${result.is_error}\``,
    result.num_turns === undefined ? null : `${result.num_turns} turns`,
    result.duration_ms === undefined
      ? null
      : `in ${formatDuration(result.duration_ms)}`,
  ].filter((part): part is string => part !== null);
  lines.push(
    ending.length === 0
      ? "Session result: the result message named neither an ending nor a turn count."
      : `Session result: ${ending.join(", ")}.`,
  );

  const count =
    result.permission_denials_count ?? result.permission_denials?.length;
  if (count === undefined) {
    lines.push("Permission denials: not reported by this session.");
  } else {
    const named =
      result.permission_denials === undefined ||
      result.permission_denials.length === 0
        ? ""
        : ` — ${formatDenials(result.permission_denials)}`;
    lines.push(`Permission denials: ${count}${named}.`);
  }

  lines.push(
    result.result === undefined
      ? "Final message: the result message carried none."
      : `Final message: ${finalMessage(result.result)}`,
  );
  return lines;
}
