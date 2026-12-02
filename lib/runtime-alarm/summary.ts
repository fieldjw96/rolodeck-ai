import { redactMessage, stripQuery } from "./redact";
import type { RequestLogEntry, RuntimeLogEntry } from "./parse";

export type RuntimeErrorsSummary = {
  windowStart: string;
  windowEnd: string;
  errorCount: number;
  requestCount: number;
  levelCounts: { level: string; count: number }[];
  routeCounts: { path: string; httpStatus: number; count: number }[];
  sampleMessages: string[];
};

/** Bounds on what reaches the public issue body: a handful of rows, not every distinct one. */
const MAX_ROUTES = 10;
const MAX_SAMPLE_MESSAGES = 5;
const MAX_MESSAGE_LENGTH = 200;

export function summariseRuntimeErrors(
  runtimeEntries: RuntimeLogEntry[],
  requestEntries: RequestLogEntry[],
  window: { start: Date; end: Date },
): RuntimeErrorsSummary {
  const levelCounts = new Map<string, number>();
  for (const entry of runtimeEntries) {
    levelCounts.set(entry.level, (levelCounts.get(entry.level) ?? 0) + 1);
  }

  const routeCounts = new Map<
    string,
    { path: string; httpStatus: number; count: number }
  >();
  for (const entry of requestEntries) {
    const path = stripQuery(entry.requestPath);
    const key = `${entry.responseStatusCode} ${path}`;
    const existing = routeCounts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      routeCounts.set(key, {
        path,
        httpStatus: entry.responseStatusCode,
        count: 1,
      });
    }
  }

  const sampleMessages = [
    ...new Set(
      runtimeEntries
        .map((entry) =>
          redactMessage(entry.message).replace(/\s+/g, " ").trim(),
        )
        .filter((message) => message !== "")
        .map((message) =>
          message.length > MAX_MESSAGE_LENGTH
            ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…`
            : message,
        ),
    ),
  ].slice(0, MAX_SAMPLE_MESSAGES);

  return {
    windowStart: window.start.toISOString(),
    windowEnd: window.end.toISOString(),
    errorCount: runtimeEntries.length,
    requestCount: requestEntries.length,
    levelCounts: [...levelCounts.entries()]
      .map(([level, count]) => ({ level, count }))
      .sort((a, b) => b.count - a.count),
    routeCounts: [...routeCounts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, MAX_ROUTES),
    sampleMessages,
  };
}

/** Whether the window is worth an alarm: any error-or-fatal log line, or any 5xx request. */
export function hasRuntimeErrors(summary: RuntimeErrorsSummary): boolean {
  return summary.errorCount > 0 || summary.requestCount > 0;
}

/**
 * The whole issue body. Aggregates only, by construction: counts, the window, a table of
 * route and status with query strings already stripped by `summariseRuntimeErrors`, and at
 * most a handful of already-redacted, already-truncated sample messages. Nothing here reaches
 * for a raw log line, because the repository is public.
 */
export function formatRuntimeErrorsMarkdown(
  summary: RuntimeErrorsSummary,
): string {
  const lines: string[] = [];
  lines.push(`Window: ${summary.windowStart} to ${summary.windowEnd}`, "");
  lines.push(
    `${summary.errorCount} error-or-fatal runtime log line(s) and ` +
      `${summary.requestCount} 5xx request(s) in this window.`,
    "",
  );

  if (summary.levelCounts.length > 0) {
    lines.push("| Level | Count |", "| --- | --- |");
    for (const { level, count } of summary.levelCounts) {
      lines.push(`| ${level} | ${count} |`);
    }
    lines.push("");
  }

  if (summary.routeCounts.length > 0) {
    lines.push("| Route | Status | Count |", "| --- | --- | --- |");
    for (const { path, httpStatus, count } of summary.routeCounts) {
      lines.push(`| \`${path}\` | ${httpStatus} | ${count} |`);
    }
    lines.push("");
  }

  if (summary.sampleMessages.length > 0) {
    lines.push("Sample error messages (redacted):", "");
    for (const message of summary.sampleMessages) {
      lines.push(`- \`${message}\``);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
