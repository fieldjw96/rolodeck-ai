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

  return collapseWhitespace(decodeEntities(result));
}

/** The elements whose content is never rendered, dropped whole before anything is tokenised. */
const DROPPED_CONTENT_ELEMENTS = ["script", "style", "noscript", "template"];

const COMMENT_PATTERN = /<!--[\s\S]*?-->/g;

/**
 * Matches one open or close tag, capturing its name and (for an open tag) its attributes. The
 * attrs group consumes a double- or single-quoted value whole, rather than stopping at the
 * first literal `>`, because a quoted attribute value is free to contain one (`title="a > b"`).
 * Stopping early there used to truncate the match before a later attribute in the same tag —
 * `aria-hidden`, `hidden`, `style` — was ever seen, so `isHiddenElement` judged the tag by a
 * partial attribute string and let a hidden node's text through as visible.
 */
const TAG_PATTERN =
  /<(\/?)([a-zA-Z][\w-]*)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>/g;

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

function isHiddenStyle(style: string): boolean {
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon === -1) {
      continue;
    }

    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration
      .slice(colon + 1)
      .trim()
      .toLowerCase();

    if (property === "display" && value === "none") {
      return true;
    }
    if (property === "visibility" && value === "hidden") {
      return true;
    }
    if (
      (property === "opacity" ||
        property === "width" ||
        property === "height" ||
        property === "font-size") &&
      isZero(value)
    ) {
      return true;
    }
  }

  return false;
}

function isZero(value: string | undefined): boolean {
  return value !== undefined && /^0(?:\.0+)?(?:px|%)?$/.test(value.trim());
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
