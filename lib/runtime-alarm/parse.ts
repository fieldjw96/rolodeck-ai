import { z } from "zod";

const runtimeLogEntrySchema = z.object({
  level: z.string().default("unknown"),
  message: z.string().default(""),
});

const requestLogEntrySchema = z.object({
  path: z.string().default(""),
  httpStatus: z.number().default(0),
});

export type RuntimeLogEntry = z.infer<typeof runtimeLogEntrySchema>;
export type RequestLogEntry = z.infer<typeof requestLogEntrySchema>;

/**
 * `vercel logs ... --json` is one JSON value per line (NDJSON) in every version observed so
 * far, but a CLI that instead wraps a window's lines in a single array must not crash the job
 * over it, and neither must one unparsable line. A blank or malformed line is skipped rather
 * than failing the whole summary: this reads production's own logs, not a Source's scraped
 * page, so the "fail loudly at the edge" rule CLAUDE.md states for ingest does not apply here
 * — a window the CLI reports oddly is still better summarised as "0 of what parsed" than not
 * summarised at all.
 */
function parseRecords(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];

  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    // Not one JSON value for the whole window; fall through to NDJSON below.
  }

  return trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

export function parseRuntimeLogEntries(text: string): RuntimeLogEntry[] {
  return parseRecords(text).flatMap((record) => {
    const result = runtimeLogEntrySchema.safeParse(record);
    return result.success ? [result.data] : [];
  });
}

export function parseRequestLogEntries(text: string): RequestLogEntry[] {
  return parseRecords(text).flatMap((record) => {
    const result = requestLogEntrySchema.safeParse(record);
    return result.success ? [result.data] : [];
  });
}
