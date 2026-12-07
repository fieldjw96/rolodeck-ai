import { decodeEntities } from "./entities";

/**
 * Reduces a string that may carry HTML down to the words a person would actually see, dropping
 * everything a browser would never show on screen rather than merely flattening it into the
 * result. See Ticket #453: scraped company and event copy has carried hidden instruction text —
 * `display:none`, `aria-hidden`, `sr-only` and the like — addressed at an AI reader rather than
 * a human, and every parser that merely stripped tags (`lib/ingest/team-page.ts`'s own
 * `visibleText`, the various `descriptionText`/`plainTextFrom` helpers) kept it, because
 * flattening a hidden node's tags still leaves its text behind.
 *
 * In order: comments and the content of `script`/`style`/`noscript`/`template` are dropped
 * outright, since neither is ever rendered; then every element this judges hidden — see
 * `isHiddenElement` — is dropped, content and all; what remains has its tags stripped, its
 * entities decoded, and its whitespace collapsed to single spaces. A string with no markup at
 * all passes through untouched but for that last trim.
 */
export function plainVisibleText(raw: string): string {
  return collapseWhitespace(stripInvisibleCharacters(sanitiseMarkup(raw)));
}

/**
 * `plainVisibleText` without the invisible-character strip, kept for
 * `db/plain-visible-text-backfill.ts` alone: comparing this against `plainVisibleText` on the
 * same row is how the backfill tells "this row changed because of a hidden element or class"
 * apart from "this row changed only because of an invisible character", without running the
 * sanitiser's hidden-element judgement twice over two different code paths.
 */
export function plainVisibleTextKeepingInvisibleCharacters(
  raw: string,
): string {
  return collapseWhitespace(sanitiseMarkup(raw));
}

function sanitiseMarkup(raw: string): string {
  // Replaced with a space rather than nothing, so a comment or a dropped element sitting
  // between two words of real text cannot fuse them into one.
  let html = raw.replace(COMMENT_PATTERN, " ");

  for (const element of DROPPED_CONTENT_ELEMENTS) {
    html = html.replace(
      new RegExp(`<${element}\\b[^>]*>[\\s\\S]*?<\\/${element}\\s*>`, "gi"),
      " ",
    );
  }

  let result = "";
  let lastIndex = 0;
  const stack: { readonly name: string; readonly hidden: boolean }[] = [];
  const hiddenNow = () => stack.length > 0 && stack[stack.length - 1]!.hidden;

  TAG_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TAG_PATTERN.exec(html)) !== null) {
    const text = html.slice(lastIndex, match.index);
    if (text.length > 0 && !hiddenNow()) {
      result += text;
    }
    lastIndex = TAG_PATTERN.lastIndex;

    const whole = match[0];
    const name = (match[2] ?? "").toLowerCase();
    const attrs = match[3] ?? "";
    const isClose = whole.startsWith("</");

    if (isClose) {
      // Pops back to, and including, the nearest matching open tag, which is what lets an
      // unbalanced or mismatched close tag (hostile markup, per CLAUDE.md) cost this nothing
      // beyond itself: a close tag matching nothing on the stack is simply ignored.
      const openedAt = stack.map((entry) => entry.name).lastIndexOf(name);
      if (openedAt !== -1) {
        stack.length = openedAt;
      }
      if (!hiddenNow()) {
        result += " ";
      }
      continue;
    }

    const hidden = isHiddenElement(attrs) || hiddenNow();
    const selfClosing =
      SELF_CLOSING_PATTERN.test(whole) || VOID_ELEMENTS.has(name);

    if (!selfClosing) {
      stack.push({ name, hidden });
    }

    if (!hidden) {
      result += " ";
    }
  }

  const tail = html.slice(lastIndex);
  if (tail.length > 0 && !hiddenNow()) {
    result += tail;
  }

  return decodeEntities(result);
}

/**
 * The elements whose content is never rendered, dropped whole before anything is tokenised.
 * `svg`, `head`, `title`, `iframe`, `object`, `textarea`, `select` and `datalist` join
 * `script`/`style`/`noscript`/`template` here per Ticket #469: none of the eight ever shows its
 * content as the page's own visible text, so a parser that merely stripped their tags (rather
 * than dropping them whole, as this already did for the first four) would keep an SVG's
 * `<title>`, an unselected `<option>` or an `<iframe>`'s fallback text as if it were prose.
 */
const DROPPED_CONTENT_ELEMENTS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "head",
  "title",
  "iframe",
  "object",
  "textarea",
  "select",
  "datalist",
];

const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;

/**
 * Matches one open or close tag, capturing its name and (for an open tag) its attributes. The
 * attrs group consumes a double- or single-quoted value whole, rather than stopping at the
 * first literal `>`, because a quoted attribute value is free to contain one (`title="a > b"`).
 * Stopping early there used to truncate the match before a later attribute in the same tag —
 * `aria-hidden`, `hidden`, `style` — was ever seen, so `isHiddenElement` judged the tag by a
 * partial attribute string and let a hidden node's text through as visible.
 */
const TAG_PATTERN = /<(\/?)([a-zA-Z][\w-]*)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>/g;

const SELF_CLOSING_PATTERN = /\/\s*>$/;

/** Elements with no closing tag, so they never push onto the open-element stack. */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/**
 * Class names a site styles out of sight by convention rather than inline, carried on an
 * element a screen reader (or, per this Ticket, an AI agent reading the page) still sees.
 */
const HIDDEN_CLASS_NAMES: ReadonlySet<string> = new Set([
  "hidden",
  "visually-hidden",
  "visuallyhidden",
  "sr-only",
  "screen-reader-text",
  "d-none",
  "hide",
  "invisible",
  "screen-reader-only",
  "assistive-text",
  "a11y-hidden",
  "offscreen",
  "off-screen",
  "u-hidden",
  "u-sr-only",
  "is-hidden",
  "govuk-visually-hidden",
  "opacity-0",
]);

/**
 * One attribute, as `parseAttrs` below tokenises it: its name, lower-cased, and its value
 * exactly as written — `undefined` for a boolean attribute written with no `=` at all, as
 * `hidden` on its own is.
 */
type Attr = { readonly name: string; readonly value: string | undefined };

/**
 * Matches one `name`, or one `name=value` (double-quoted, single-quoted, or bare), consuming a
 * quoted value whole so nothing inside it is ever revisited as an attribute name of its own.
 * That is the point: `isHiddenElement` used to run `hasBooleanAttr`/`attrValue` as a substring
 * search over the whole, unparsed attribute text, so the word "hidden" sitting inside some
 * other attribute's own value — `title="Hidden fees apply"`, `alt="any hidden costs"` — read as
 * the boolean `hidden` attribute itself and dropped a visible element's real text. Tokenising
 * attrs into discrete `{name, value}` pairs first means a name is only ever matched against an
 * actual attribute name, never against text that merely happens to sit inside someone else's
 * quoted value. The name character class excludes `/`, so a self-closing tag's trailing slash
 * is never captured as an attribute of its own.
 */
const ATTR_PATTERN =
  /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(attrs: string): readonly Attr[] {
  const result: Attr[] = [];

  ATTR_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_PATTERN.exec(attrs)) !== null) {
    result.push({
      name: match[1]!.toLowerCase(),
      value: match[2] ?? match[3] ?? match[4],
    });
  }

  return result;
}

function findAttr(attrs: readonly Attr[], name: string): Attr | undefined {
  return attrs.find((attr) => attr.name === name);
}

/** The regex `<(\/?)([a-zA-Z][\w-]*)\b` already strips the slash into its own group, so this
 * only ever sees an open tag's own attribute text. */
function isHiddenElement(rawAttrs: string): boolean {
  const attrs = parseAttrs(rawAttrs);

  if (findAttr(attrs, "hidden") !== undefined) {
    return true;
  }

  if ((findAttr(attrs, "aria-hidden")?.value ?? "").toLowerCase() === "true") {
    return true;
  }

  const classAttr = findAttr(attrs, "class")?.value;
  if (classAttr !== undefined) {
    const classes = classAttr.split(/\s+/).map((name) => name.toLowerCase());
    if (classes.some((name) => HIDDEN_CLASS_NAMES.has(name))) {
      return true;
    }
  }

  const style = findAttr(attrs, "style")?.value;
  if (style !== undefined && isHiddenStyle(style)) {
    return true;
  }

  return (
    isZero(findAttr(attrs, "width")?.value) ||
    isZero(findAttr(attrs, "height")?.value)
  );
}

/**
 * Every declaration in an inline `style`, keyed by property name with `!important` (with or
 * without a space before it) stripped from the value — a site that hides a node from a human
 * but wants it to win any cascade still hides it from this just as well. Several of the
 * techniques below only hide a node in combination (`position` with an offset,
 * `overflow:hidden` with a height), which is why this collects the whole declaration block into
 * one lookup rather than deciding property-by-property as it is seen.
 */
function parseStyleDeclarations(style: string): ReadonlyMap<string, string> {
  const declarations = new Map<string, string>();

  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon === -1) {
      continue;
    }

    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration
      .slice(colon + 1)
      .trim()
      .toLowerCase()
      .replace(/\s*!important\s*$/, "")
      .trim();

    declarations.set(property, value);
  }

  return declarations;
}

function isHiddenStyle(style: string): boolean {
  const declarations = parseStyleDeclarations(style);
  const value = (property: string): string | undefined =>
    declarations.get(property);

  if (value("display") === "none") {
    return true;
  }
  if (value("visibility") === "hidden" || value("visibility") === "collapse") {
    return true;
  }
  if (
    isZero(value("opacity")) ||
    isZero(value("width")) ||
    isZero(value("height")) ||
    isZero(value("font-size")) ||
    isTinyLength(value("font-size"), 1) ||
    isZero(value("line-height"))
  ) {
    return true;
  }

  const position = value("position");
  if (position === "absolute" || position === "fixed") {
    for (const offsetProperty of [
      "left",
      "top",
      "right",
      "bottom",
      "text-indent",
    ]) {
      if (isFarOffscreen(value(offsetProperty))) {
        return true;
      }
    }
  }

  if (isClippedToNothing(value("clip"))) {
    return true;
  }
  if (isInsetClippedToNothing(value("clip-path"))) {
    return true;
  }
  if (isTransparentColor(value("color"))) {
    return true;
  }

  if (value("overflow") === "hidden") {
    const maxHeight = value("max-height");
    const height = value("height");
    if (
      isZero(maxHeight) ||
      isZero(height) ||
      isTinyLength(maxHeight, 1) ||
      isTinyLength(height, 1)
    ) {
      return true;
    }
  }

  return false;
}

function isZero(value: string | undefined): boolean {
  return value !== undefined && /^0(?:\.0+)?(?:px|%)?$/.test(value.trim());
}

/** A length of `max` pixels or fewer — `0` with no unit counts too, since `isZero` already does. */
function isTinyLength(value: string | undefined, max: number): boolean {
  if (value === undefined) {
    return false;
  }
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value.trim());
  return match !== null && Number.parseFloat(match[1]!) <= max;
}

/** A negative offset of 500px or more — the "shove it off the viewport" technique. */
function isFarOffscreen(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const match = /^(-\d+(?:\.\d+)?)px$/.exec(value.trim());
  return match !== null && Number.parseFloat(match[1]!) <= -500;
}

/** `clip: rect(0, 0, 0, 0)` (any whitespace, with or without the `px` unit on each `0`). */
function isClippedToNothing(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  return /^rect\(\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*,\s*0(?:px)?\s*\)$/.test(
    value.trim(),
  );
}

/** `clip-path: inset(50%)` or `inset(100%)` — a box clipped to half or all of itself away. */
function isInsetClippedToNothing(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  return /^inset\(\s*(?:50|100)%\s*\)$/.test(value.trim());
}

/** `color: transparent`, or an `rgba()`/`rgb()` value whose alpha channel is zero. */
function isTransparentColor(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed === "transparent") {
    return true;
  }
  const match =
    /^rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*(\d+(?:\.\d+)?)\s*\)$/.exec(
      trimmed,
    );
  return match !== null && Number.parseFloat(match[1]!) === 0;
}

/**
 * Zero-width space, zero-width joiner and non-joiner, word joiner, the invisible math
 * operators, and the byte-order mark — every character Ticket #481's hidden-text scan and URL
 * rule name as "zero-width and joiner characters". Exported so `lib/testing/hidden-text-scan.ts`
 * and the URL-rejection rule in `db/profile-input.ts`, `db/opening-input.ts`, `db/event-input.ts`
 * and `db/news.ts` reuse this range rather than restating it; `stripInvisibleCharacters` below
 * does not use this constant directly, because it treats a single ZWJ between two non-space
 * characters as load-bearing for emoji sequences rather than removing it unconditionally.
 */
export const ZERO_WIDTH_AND_JOINER_PATTERN =
  /[​-‍⁠-⁤﻿]/gu;

/** The soft hyphen (U+00AD), a human reader never sees unless the browser actually breaks the
 * line there. Exported for the same reuse as `ZERO_WIDTH_AND_JOINER_PATTERN`. */
export const SOFT_HYPHEN_PATTERN = /­/gu;

/** The bidi embedding, override and isolate controls, which can reorder what a human reads
 * without the underlying characters changing at all. Exported for the same reuse. */
export const BIDI_CONTROL_PATTERN = /[‪-‮⁦-⁩]/gu;

/** The Unicode Tag block, used to smuggle text inside what looks like a single emoji — see
 * `toTagBlock` in `plain-visible-text.test.ts`. Exported for the same reuse. */
export const UNICODE_TAG_PATTERN = /[\u{E0000}-\u{E007F}]/gu;

/** Every C0/C1 control character other than tab, newline and carriage return, which render as
 * whitespace rather than nothing. Exported for the same reuse. */
export const OTHER_CONTROL_CHARACTER_PATTERN =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u0080-\u009F]/gu;

const HOSTILE_URL_CHARACTER_PATTERNS = [
  ZERO_WIDTH_AND_JOINER_PATTERN,
  SOFT_HYPHEN_PATTERN,
  BIDI_CONTROL_PATTERN,
  UNICODE_TAG_PATTERN,
  OTHER_CONTROL_CHARACTER_PATTERN,
];

/**
 * Whether `text` carries any of the characters above. This is the check a URL field a Source
 * states runs before it is accepted — `db/profile-input.ts`'s `httpUrl`, `db/opening-input.ts`'s
 * posting `url`, and the Event and News `url` schemas — per Ticket #481: a URL is rejected,
 * naming the field, rather than text-sanitised, because rewriting a link a company's own site or
 * board states is not this repo's to do.
 */
export function hasHostileCharacters(text: string): boolean {
  return HOSTILE_URL_CHARACTER_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

/**
 * A run of two or more zero-width joiners/non-joiners is never a single valid emoji ZWJ
 * sequence (those only ever have one ZWJ between two components), so it is removed outright
 * rather than considered for the single-character exception below.
 */
const JOINER_RUN_PATTERN = /[\u{200C}\u{200D}]{2,}/gu;

/** Zero-width non-joiner (U+200C) is never load-bearing for this repo's own rendering, unlike
 * zero-width joiner, so — unlike U+200D below — it is always removed. */
const ZWNJ_PATTERN = /\u{200C}/gu;

/**
 * Every other character a browser renders as nothing: zero-width space, word joiner and the
 * invisible math operators, the BOM, soft hyphen, the bidi embedding/override and isolate
 * controls, the Unicode Tag block (used to smuggle text inside what looks like a single emoji),
 * and the C0/C1 control characters other than tab, newline and carriage return — those three
 * are left to `collapseWhitespace` below, which folds them into an ordinary space same as any
 * other whitespace. U+FE0F (the emoji presentation selector) and NBSP are deliberately absent:
 * both render as something, so neither belongs here.
 */
const OTHER_INVISIBLE_PATTERN =
  /[\u{00AD}\u{200B}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}\u{0000}-\u{0008}\u{000B}\u{000C}\u{000E}-\u{001F}\u{007F}\u{0080}-\u{009F}\u{E0000}-\u{E007F}]/gu;

/**
 * Removes the Unicode characters a human reader never sees at all — as opposed to
 * `isHiddenElement`/`isHiddenStyle`, which drop a whole element a browser never paints — so text
 * smuggled between two ordinary words via zero-width characters cannot survive as readable
 * instructions for an AI agent while showing nothing to a person. Runs after `decodeEntities`,
 * so the same characters arriving as `&#8203;` or `&#x200B;` are caught too.
 *
 * Zero-width joiner (U+200D) is the one exception: a single ZWJ sitting between two non-space
 * characters is what stitches an emoji family or a flag into one grapheme, so it is kept there
 * and removed everywhere else — at the start or end of the string, next to whitespace, or as
 * part of a run of two or more joiners/non-joiners, none of which is a real emoji sequence.
 */
function stripInvisibleCharacters(text: string): string {
  const withoutJoinerRuns = text.replace(JOINER_RUN_PATTERN, "");
  const withoutZwnj = withoutJoinerRuns.replace(ZWNJ_PATTERN, "");

  const withZwjResolved = withoutZwnj.replace(
    /\u{200D}/gu,
    (match, offset: number, whole: string) => {
      const before = whole[offset - 1];
      const after = whole[offset + 1];
      const isContentChar = (char: string | undefined): boolean =>
        char !== undefined && !/\s/.test(char);
      return isContentChar(before) && isContentChar(after) ? match : "";
    },
  );

  return withZwjResolved.replace(OTHER_INVISIBLE_PATTERN, "");
}

/**
 * Every run of whitespace — including a newline, which a Profile's own description has no
 * structure worth keeping across — collapsed to one space, then trimmed. A string with no
 * markup and ordinary spacing passes through unchanged but for that trim, which is the "already
 * plain text" guarantee the Ticket asks for.
 */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
