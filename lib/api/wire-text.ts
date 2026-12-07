import {
  hasHostileCharacters,
  plainVisibleText,
} from "../ingest/plain-visible-text";

/**
 * A `<` or `&` is the two characters `plainVisibleText`'s own markup pass (`sanitiseMarkup`,
 * `decodeEntities`) ever acts on — a string with neither has nothing for that pass to do.
 */
const MARKUP_CHARACTER_PATTERN = /[<&]/;

/**
 * The API boundary's own guard, next to `db/ingest.ts`'s `sanitizeCandidate` and
 * `db/openings.ts`'s `sanitizePosting`, per Ticket #481: every ingest write path and the
 * backfill already run `plainVisibleText` over the free-text fields a Source states, but a row
 * written before this Ticket's migration, or by a path this Ticket missed, must not reach a
 * browser carrying hidden instruction text either. Every `GET` route's `toJson` runs this over
 * `name`, `description`, `location`, a founder's `name`/`role`/`bio`, a posting's `title` and
 * `location`, and the News and Events routes' own free-text fields.
 *
 * `value` has almost always already been sanitised once, at write time, so the fast path —
 * no `<`, `&`, invisible or control character at all — is what every request actually takes:
 * `plainVisibleText`'s own markup and entity passes have nothing to do to a string without a
 * `<` or `&`, and `hasHostileCharacters` is the same single pass over the string
 * `db/profile-input.ts`'s URL rule already runs, so this is one check, not two. Only a value
 * that still has markup or an invisible character left in it pays for the full
 * `plainVisibleText` pass — the Deck's performance budget (`e2e/deck-performance.spec.ts`) is
 * kept by this costing no more than that one pass over each string, never a second query or a
 * per-request allocation beyond it.
 */
export function wireText(value: string): string {
  if (!MARKUP_CHARACTER_PATTERN.test(value) && !hasHostileCharacters(value)) {
    return value;
  }

  return plainVisibleText(value);
}

/** `wireText` for a field a Source may state nothing about, same null-through-null shape every
 * nullable wire field in this repo already keeps. */
export function wireTextNullable(value: string | null): string | null {
  return value === null ? null : wireText(value);
}
