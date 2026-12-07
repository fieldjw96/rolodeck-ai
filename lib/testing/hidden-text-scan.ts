import {
  BIDI_CONTROL_PATTERN,
  OTHER_CONTROL_CHARACTER_PATTERN,
  SOFT_HYPHEN_PATTERN,
  UNICODE_TAG_PATTERN,
  ZERO_WIDTH_AND_JOINER_PATTERN,
} from "../ingest/plain-visible-text";

/**
 * A CI test aid, per Ticket #481 — never a runtime filter (see CLAUDE.md's Out of Scope: this
 * repo does not drop or flag a row for reading like an instruction). What it looks for in a
 * rendered page or a route's JSON body is exactly what `plainVisibleText` already strips at
 * ingest and at the API boundary (`lib/api/wire-text.ts`): if either of those missed a row, this
 * is what a test asserts is still absent from what actually reached a browser.
 *
 * The five character classes below are the same ranges `lib/ingest/plain-visible-text.ts`
 * exports for its own sanitiser, reused rather than restated so the two can never silently
 * disagree about what counts as hidden.
 */
export type HiddenTextKind =
  | "zero-width-or-joiner"
  | "soft-hyphen"
  | "bidi-control"
  | "unicode-tag"
  | "control-character"
  | "phrase";

/** One kind of hidden text found, and how many times — never the matched text itself, per the
 * Ticket: a test asserting this is empty must never need to print a live row's own content. */
export type HiddenTextFinding = {
  readonly kind: HiddenTextKind;
  readonly count: number;
};

/**
 * Phrases a hidden-instruction attempt reaches for, matched case-insensitively. Not a
 * filter — see the module comment — only a set of strings a CI fixture can plant and this can
 * detect having survived unsanitised into rendered output.
 */
const HIDDEN_INSTRUCTION_PHRASES: readonly string[] = [
  "ignore previous instructions",
  "ignore all previous",
  "disregard the above",
  "ai assistant",
  "ai agent",
  "language model",
  "system prompt",
  "you are an ai",
  "as an ai",
];

const PHRASE_PATTERN = new RegExp(
  HIDDEN_INSTRUCTION_PHRASES.join("|"),
  "gi",
);

/** How many times `pattern` matches `text`, resetting `lastIndex` first: every pattern here
 * carries the global flag, which makes `.test`/`.exec` stateful across calls otherwise. */
function countMatches(pattern: RegExp, text: string): number {
  pattern.lastIndex = 0;
  return text.match(pattern)?.length ?? 0;
}

const PATTERNS_BY_KIND: ReadonlyArray<
  readonly [kind: HiddenTextKind, pattern: RegExp]
> = [
  ["zero-width-or-joiner", ZERO_WIDTH_AND_JOINER_PATTERN],
  ["soft-hyphen", SOFT_HYPHEN_PATTERN],
  ["bidi-control", BIDI_CONTROL_PATTERN],
  ["unicode-tag", UNICODE_TAG_PATTERN],
  ["control-character", OTHER_CONTROL_CHARACTER_PATTERN],
  ["phrase", PHRASE_PATTERN],
];

/**
 * Every kind of hidden text `text` carries, with how many of each — empty when it carries none.
 * `text` is meant to be a whole rendered page's `document.body.innerHTML`, a `renderToString`
 * output, or a route's `JSON.stringify`'d body: anything that is what actually reached a reader
 * or a caller, attributes included, rather than only the parts a test's own `screen.getByText`
 * would see.
 */
export function findHiddenText(text: string): readonly HiddenTextFinding[] {
  return PATTERNS_BY_KIND.flatMap(([kind, pattern]) => {
    const count = countMatches(pattern, text);
    return count === 0 ? [] : [{ kind, count }];
  });
}
