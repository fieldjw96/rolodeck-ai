/**
 * Strips anything that could identify a person before a line reaches a public GitHub issue.
 * The email pattern is the one Ticket #378 specified; UUIDs cover Supabase `user_id`s and the
 * `request_id` `lib/api/authenticated.ts` logs alongside an error, which is otherwise exactly
 * the kind of opaque identifier that would leak through an error message untouched.
 */
const EMAIL_PATTERN = /[^\s@<>()"']+@[^\s@<>()"']+\.[A-Za-z]{2,}/g;
const UUID_PATTERN =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export function redactMessage(text: string): string {
  return text.replace(EMAIL_PATTERN, "[email]").replace(UUID_PATTERN, "[id]");
}

/** A path with its query string removed, so a `?code=...` callback value never appears. */
export function stripQuery(path: string): string {
  const index = path.indexOf("?");
  return index === -1 ? path : path.slice(0, index);
}
