import { z } from "zod";

/**
 * Why the team-page model step stopped, read from `anthropics/claude-code-action`'s own
 * execution output file (its `execution_file` step output; see `claude-review.yml`'s own use
 * of it). The file holds one JSON object per Claude Code SDK message for the run, and the last
 * one carrying `type: "result"` is the one that says how the run ended. See Ticket #493: the
 * action's job log hides everything but init and this result, and even that was invisible
 * before this module, because nothing read the file it was written to.
 *
 * Counts (`subtype`, `is_error`, `num_turns`, answer file count) are always logged. When
 * `answers=0`, a second line summarises the final reply as presence, character count, and a
 * fixed vocabulary of stop-reason *signals* derived from keyword matches — never the reply
 * text itself. That keeps page text, company names, profile ids and tokens out of the job log
 * and step summary by construction (Ticket #533), while still distinguishing "found no files"
 * from "said nothing" from "mentioned a path denial".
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
  /** The result message's final reply, when the SDK included one. Never logged as text. */
  readonly finalMessage: string | undefined;
};

/**
 * Fixed stop-reason signals matched against the final reply. Each pattern is a shape of
 * explanation, not a value from a page: a hit becomes a token on the log line; the matched
 * text never does.
 */
const FINAL_MESSAGE_SIGNALS: ReadonlyArray<{
  readonly name: string;
  readonly pattern: RegExp;
}> = [
  {
    name: "no_files",
    pattern:
      /\b(?:no\s+(?:\w+\s+){0,3}files?\b|found\s+0\b|zero\s+files?\b|empty\s+(?:directory|folder|glob)\b|no\s+matches?\b)/i,
  },
  {
    name: "path_denied",
    pattern:
      /\b(?:outside|permission(?:s)?\s+denied|not\s+allowed|cannot\s+(?:read|write|access)|could\s+not\s+(?:read|write|access)|refused)\b/i,
  },
  {
    name: "gave_up",
    pattern:
      /\b(?:nothing\s+(?:to|left\s+to)\s+(?:do|process)|no\s+work\s+(?:to\s+do|left)|already\s+done)\b/i,
  },
  {
    name: "error",
    pattern: /\b(?:error|failed|failure|unable)\b/i,
  },
];

/**
 * Turns the model's final reply into a counts-and-signals line. The reply text never appears
 * in the return value — only whether it was present, how long it was, and which fixed signal
 * names matched — so a company name or page quote cannot reach the log.
 */
export function summarizeModelFinalMessage(text: string | undefined): string {
  if (text === undefined) {
    return "(none)";
  }
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed === "") {
    return "empty";
  }
  const signals = FINAL_MESSAGE_SIGNALS.filter(({ pattern }) =>
    pattern.test(collapsed),
  ).map(({ name }) => name);
  const signalPart =
    signals.length === 0 ? "signals=none" : `signals=${signals.join(",")}`;
  return `present chars=${collapsed.length} ${signalPart}`;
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
 * line carries presence/length/signals from the final reply — never the reply text, a prompt,
 * a page, a company name or a profile id.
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
  return (
    `${counts}\n` +
    `model final (answers=0): ${summarizeModelFinalMessage(summary.finalMessage)}`
  );
}
