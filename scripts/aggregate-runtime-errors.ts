import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

import {
  parseRequestLogEntries,
  parseRuntimeLogEntries,
} from "../lib/runtime-alarm/parse";
import {
  formatRuntimeErrorsMarkdown,
  hasRuntimeErrors,
  summariseRuntimeErrors,
} from "../lib/runtime-alarm/summary";

/**
 * Ticket #435: turns the two files `.github/workflows/production-runtime-errors.yml`'s
 * `read_logs` step wrote — one `vercel logs --level error --level fatal` window, one
 * `vercel logs --status-code 5xx` window, both JSON Lines from the same `vercel logs` command
 * — into the redacted aggregate that step goes into a public GitHub issue. The parsing and
 * formatting this calls are `lib/runtime-alarm`'s, and are what the unit tests cover; this
 * file is argv-free glue, the same role `scripts/smoke.ts` plays for `lib/smoke`.
 *
 * Exits 0 whether or not errors were found — finding errors is a successful check, not a
 * failed one, so the workflow's close-alarm step still gets to run on a clean window. Reading
 * the files or writing the report is the only thing that can make this throw.
 */
function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`set ${name}`);
  }
  return value;
}

function main(): void {
  const runtimeText = readFileSync(requireEnv("RUNTIME_LOG_FILE"), "utf8");
  const requestText = readFileSync(requireEnv("REQUEST_LOG_FILE"), "utf8");
  const windowStart = new Date(requireEnv("WINDOW_START"));
  const windowEnd = new Date(requireEnv("WINDOW_END"));

  const summary = summariseRuntimeErrors(
    parseRuntimeLogEntries(runtimeText),
    parseRequestLogEntries(requestText),
    { start: windowStart, end: windowEnd },
  );

  writeFileSync(
    requireEnv("RUNTIME_ERRORS_REPORT"),
    formatRuntimeErrorsMarkdown(summary),
  );

  appendFileSync(
    requireEnv("GITHUB_OUTPUT"),
    `has_errors=${hasRuntimeErrors(summary)}\n`,
  );

  console.log(
    `${summary.errorCount} error-or-fatal runtime log line(s), ` +
      `${summary.requestCount} 5xx request(s), ` +
      `window ${summary.windowStart} to ${summary.windowEnd}`,
  );
}

main();
