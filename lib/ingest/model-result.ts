import { z } from "zod";

import {
  MAX_FINAL_MESSAGE,
  redactCredentials,
} from "../foreman/execution-report";

/**
 * Why the team-page model step stopped, read from `anthropics/claude-code-action`'s own
 * execution output file (its `execution_file` step output; see `claude-review.yml`'s own use
 * of it). The file holds one JSON object per Claude Code SDK message for the run, and the last
 * one carrying `type: "result"` is the one that says how the run ended. See Ticket #493: the
 * action's job log hides everything but init and this result, and even that was invisible
 * before this module, because nothing read the file it was written to.
 *
 * Counts (`subtype`, `is_error`, `num_turns`, answer file count) are always logged. The final
 * reply text is only logged when `answers=0`, because that is the stop-early case Ticket #533
 * still could not diagnose from counts alone — and then only after credential redaction, UUID
 * scrubbing (profile ids), and the same length cap `lib/foreman/execution-report.ts` uses.
 * Prompt text, page text, and company names are never fields of this type; a model that quotes
 * them in its final reply is truncated and scrubbed, not forwarded wholesale.
 */
const resultMessageSchema = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  num_turns: z.number(),
  result: z.string().optional(),
});

export type ModelResultSummary = {
  readonly subtype: string;
  readonly isError: boolean;
  readonly numTurns: number;
  /** The result message's final reply, when the SDK included one. */
  readonly finalMessage: string | undefined;
};

/** Profile ids are UUIDs; scrub them so a zero-answer final line never names one. */
const PROFILE_ID =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Collapses whitespace, redacts credentials and profile ids, and truncates. Empty after that
 * becomes undefined so the formatter can say the message was empty rather than print nothing.
 */
export function sanitizeModelFinalMessage(
  text: string | undefined,
): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  const collapsed = redactCredentials(text)
    .replace(PROFILE_ID, "<id>")
    .replace(/\s+/gu, " ")
    .trim();
  if (collapsed === "") {
    return undefined;
  }
  return collapsed.length > MAX_FINAL_MESSAGE
    ? `${collapsed.slice(0, MAX_FINAL_MESSAGE)}...`
    : collapsed;
}

/**
 * Parses the model step's execution output file content. Null for anything that is not exactly
 * one JSON array or newline-delimited JSON holding a `type: "result"` message: a missing file
 * (`raw` undefined), content that is not JSON at all, or JSON that holds no result message. The
 * caller logs "model result unavailable" for null rather than guessing at a shape that changed.
 */
export function parseModelResult(
  raw: string | undefined,
): ModelResultSummary | null {
  if (raw === undefined) {
    return null;
  }

  const messages: unknown[] = [];
  try {
    const parsed: unknown = JSON.parse(raw);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  } catch {
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") {
        continue;
      }
      try {
        messages.push(JSON.parse(trimmed));
      } catch {
        // Not a JSON line; the file may carry non-JSON framing around the messages.
      }
    }
  }

  // The result message is the last one the run wrote, so scanning from the end finds it
  // without caring how many assistant or tool messages came before it.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const parsed = resultMessageSchema.safeParse(messages[index]);
    if (parsed.success) {
      return {
        subtype: parsed.data.subtype,
        isError: parsed.data.is_error,
        numTurns: parsed.data.num_turns,
        finalMessage: parsed.data.result,
      };
    }
  }

  return null;
}

/**
 * One or two lines, for the job log and the step summary: the model step's own report of why
 * it stopped, plus how many answer files actually exist. When that count is zero, a second
 * line carries the sanitized final reply (if any), so a stop-early run is not opaque again.
 * Never a prompt, a page, a company name or a raw profile id.
 */
export function formatModelResultLine(
  summary: ModelResultSummary | null,
  answerCount: number,
): string {
  if (summary === null) {
    return "model result unavailable";
  }
  const counts =
    `model result: subtype=${summary.subtype} is_error=${summary.isError} ` +
    `num_turns=${summary.numTurns} answers=${answerCount}`;
  if (answerCount > 0) {
    return counts;
  }
  const final = sanitizeModelFinalMessage(summary.finalMessage);
  if (final === undefined) {
    return `${counts}\nmodel final (answers=0): (none)`;
  }
  return `${counts}\nmodel final (answers=0): ${final}`;
}
