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
 * fixed vocabulary of stop-reason *signals* derived from keyword matches, and a third line
 * counts tool calls by name, tool-result errors, and the final reply's `stop_reason` — never
 * the reply text, a tool's input or output, a prompt, a page, a company name or a profile id.
 * That keeps the job log and step summary safe by construction (Ticket #533), while still
 * distinguishing "found no files" from "said nothing" from "called no tool at all" (Ticket
 * #548).
 */
const resultMessageSchema = z.looseObject({
  type: z.literal("result"),
  subtype: z.string(),
  is_error: z.boolean(),
  num_turns: z.number(),
  result: z.string().optional(),
});

/**
 * An assistant turn's `tool_use` content block. Only `name` is read — never `input`, which can
 * hold a file path, a prompt fragment or page text.
 */
const toolUseContentSchema = z.looseObject({
  type: z.literal("tool_use"),
  name: z.string(),
});

/**
 * A user turn's `tool_result` content block, the SDK's record of what a tool call returned.
 * Only `is_error` is read — never `content`, which can hold a tool's output verbatim.
 */
const toolResultContentSchema = z.looseObject({
  type: z.literal("tool_result"),
  is_error: z.boolean().optional(),
});

const assistantMessageSchema = z.looseObject({
  type: z.literal("assistant"),
  message: z.looseObject({
    content: z.array(z.unknown()).optional(),
    stop_reason: z.string().nullable().optional(),
  }),
});

const userMessageSchema = z.looseObject({
  type: z.literal("user"),
  message: z.looseObject({
    content: z.array(z.unknown()).optional(),
  }),
});

export type ModelResultSummary = {
  readonly subtype: string;
  readonly isError: boolean;
  readonly numTurns: number;
  /** The result message's final reply, when the SDK included one. Never logged as text. */
  readonly finalMessage: string | undefined;
  readonly toolCalls: ToolCallSummary;
};

export type ToolCallSummary = {
  /** Number of `tool_use` blocks seen, by tool name (for example `Glob`, `Read`, `Write`). */
  readonly counts: Readonly<Record<string, number>>;
  /** Number of `tool_result` blocks across the run whose `is_error` was true. */
  readonly toolErrorCount: number;
  /** The last assistant turn's `stop_reason`, when the file carried one. */
  readonly stopReason: string | undefined;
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
 * Parses the execution output file's content into one JSON object per SDK message, the same
 * way for every reader of the file: exactly one JSON array, or newline-delimited JSON. Empty
 * for a missing file or content that is not JSON in either shape.
 */
function parseMessages(raw: string | undefined): unknown[] {
  if (raw === undefined) {
    return [];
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
  return messages;
}

/**
 * Counts every `tool_use` block by tool name and every `tool_result` block whose `is_error`
 * was true, across every message in the run, and reads the last assistant turn's
 * `stop_reason`. Never reads a tool's `input` or a `tool_result`'s `content`, so a file path, a
 * prompt fragment or a tool's output cannot reach the summary.
 */
function summarizeToolCallsFromMessages(
  messages: readonly unknown[],
): ToolCallSummary {
  const counts: Record<string, number> = {};
  let toolErrorCount = 0;
  let stopReason: string | undefined;

  for (const message of messages) {
    const assistant = assistantMessageSchema.safeParse(message);
    if (assistant.success) {
      for (const item of assistant.data.message.content ?? []) {
        const toolUse = toolUseContentSchema.safeParse(item);
        if (toolUse.success) {
          counts[toolUse.data.name] = (counts[toolUse.data.name] ?? 0) + 1;
        }
      }
      const reason = assistant.data.message.stop_reason;
      stopReason = typeof reason === "string" ? reason : undefined;
      continue;
    }

    const user = userMessageSchema.safeParse(message);
    if (user.success) {
      for (const item of user.data.message.content ?? []) {
        const toolResult = toolResultContentSchema.safeParse(item);
        if (toolResult.success && toolResult.data.is_error === true) {
          toolErrorCount += 1;
        }
      }
    }
  }

  return { counts, toolErrorCount, stopReason };
}

/**
 * The execution output file's tool-call activity, read directly from its raw content. Exposed
 * on its own, as well as folded into `parseModelResult`'s summary, so the counts can be driven
 * from a sample file in tests without constructing a full result message too.
 */
export function summarizeToolCalls(raw: string | undefined): ToolCallSummary {
  return summarizeToolCallsFromMessages(parseMessages(raw));
}

/**
 * Formats a `ToolCallSummary` for the job log: tool-call counts by name, sorted so the line is
 * stable, then the tool-error count and the stop reason when one was found. Prints
 * `tool calls unavailable` instead of a count of zero when the file held no `tool_use` blocks
 * at all, because a session that truly called nothing and a file that could not be read for
 * tool calls are not the same claim, and the latter must not be reported as the former.
 */
export function formatToolCallSummary(summary: ToolCallSummary): string {
  const names = Object.keys(summary.counts).sort();
  if (names.length === 0) {
    return "tool calls unavailable";
  }
  const byName = names
    .map((name) => `${name}=${summary.counts[name]}`)
    .join(" ");
  const stopReasonPart =
    summary.stopReason === undefined
      ? ""
      : ` stop_reason=${summary.stopReason}`;
  return `${byName} tool_errors=${summary.toolErrorCount}${stopReasonPart}`;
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
  const messages = parseMessages(raw);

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
        toolCalls: summarizeToolCallsFromMessages(messages),
      };
    }
  }

  return null;
}

/**
 * One to three lines, for the job log and the step summary: the model step's own report of why
 * it stopped, plus how many answer files actually exist. When that count is zero, a second
 * line carries presence/length/signals from the final reply, and a third carries tool-call
 * counts by name, the tool-error count, and the stop reason — never the reply text, a prompt,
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
    `model final (answers=0): ${summarizeModelFinalMessage(summary.finalMessage)}\n` +
    `model tool calls (answers=0): ${formatToolCallSummary(summary.toolCalls)}`
  );
}
