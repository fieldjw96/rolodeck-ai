import { z } from "zod";

/**
 * Why the team-page model step stopped, read from `anthropics/claude-code-action`'s own
 * execution output file (its `execution_file` step output; see `claude-review.yml`'s own use
 * of it). The file holds one JSON object per Claude Code SDK message for the run, and the last
 * one carrying `type: "result"` is the one that says how the run ended. See Ticket #493: the
 * action's job log hides everything but init and this result, and even that was invisible
 * before this module, because nothing read the file it was written to.
 *
 * Only `subtype`, `is_error` and `num_turns` are ever read out of it. `loose` so a result
 * object carrying other fields — the final reply text, cost, usage — still matches this schema,
 * but `ModelResultSummary` below has no field for any of them, so nothing but these three ever
 * reaches a caller or a log line. CLAUDE.md's rule against logging page text, company names or
 * tokens is enforced by this type never holding them, not by care at each call site.
 */
const resultMessageSchema = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  num_turns: z.number(),
});

export type ModelResultSummary = {
  readonly subtype: string;
  readonly isError: boolean;
  readonly numTurns: number;
};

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
      };
    }
  }

  return null;
}

/**
 * One line, counts only, for the job log and the step summary: the model step's own report of
 * why it stopped, plus how many answer files actually exist. Never anything else from the
 * execution file, and never a prompt, a page, a company name or a profile id.
 */
export function formatModelResultLine(
  summary: ModelResultSummary | null,
  answerCount: number,
): string {
  if (summary === null) {
    return "model result unavailable";
  }
  return (
    `model result: subtype=${summary.subtype} is_error=${summary.isError} ` +
    `num_turns=${summary.numTurns} answers=${answerCount}`
  );
}
