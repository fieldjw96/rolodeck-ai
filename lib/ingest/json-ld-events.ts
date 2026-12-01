import { z } from "zod";

import type { EventInput } from "../../db/event-input";
import type { IngestRejection } from "../../db/profile-input";
import { ONLINE_EVENT_LOCATION } from "../location/bay-area";
import { issueField } from "../zod/issues";

/**
 * What every events Source that reads a schema.org `ItemList` of `Event`s out of a page has in
 * common. Two read one today — the named Luma calendars in `luma-calendar.ts` and Cerebral
 * Valley's curated city list in `cerebral-valley.ts` — and they publish the same document:
 * an `ItemList` whose `item`s are `Event`s with a name, a URL, an ISO start and end, and a
 * `Place`.
 *
 * Extracted rather than copied, per Ticket #404: a `Place` read two ways is two answers to
 * "where is this Event", and the Diary has one `location` column to put them in.
 *
 * What the two Sources do *not* share stays in each of them: Luma states its times with the
 * Event's own local offset and Cerebral Valley states them in UTC, so reading the clock is each
 * parser's own decision and deliberately not here. See `localDate` in `luma-calendar.ts` and
 * `pacificDateAndTime` in `cerebral-valley.ts`.
 *
 * Parsing only: nothing here fetches and nothing here writes, which is the boundary
 * `lib/ingest/boundaries.test.ts` asserts.
 */

/** Every `<script type="application/ld+json">` block's body, in page order. */
export const LD_JSON_PATTERN =
  /<script\b[^>]*\btype="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g;

/**
 * Loose about everything these parsers do not read — geo, images, offers, attendance mode.
 *
 * `address` is either a `PostalAddress` or, as schema.org also allows and Luma also sends, the
 * whole address as one string. A string carries no locality to read, and rejecting an Event over
 * it would lose a real Event for a field this only ever appends to a venue name.
 */
export const placeSchema = z.looseObject({
  "@type": z.string(),
  name: z.string().nullish(),
  address: z
    .union([
      z.string(),
      z.looseObject({ addressLocality: z.string().nullish() }),
    ])
    .nullish(),
});

/** A `Place` as the two parsers read it, for the helpers below to take. */
export type Place = z.infer<typeof placeSchema>;

/** One Source's whole read of a page: the Events that parsed, and why the rest did not. */
export type EventBatch = {
  readonly events: readonly EventInput[];
  readonly rejections: readonly IngestRejection[];
};

/** A trimmed value, or undefined when the page held nothing worth carrying. */
export function trimmedText(
  value: string | null | undefined,
): string | undefined {
  const text = value?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
}

/**
 * A batch that read no Events at all, carrying the one rejection that says why. Not exported:
 * every way of failing to find a list is in this module, and a Source's own rejections name
 * that Source's own fields.
 */
function rejectedBatch(
  field: string,
  reason: string,
  raw: unknown,
): EventBatch {
  return { events: [], rejections: [{ field, reason, raw }] };
}

/** Whether a `Place` is schema.org's "attend from anywhere" rather than a venue. */
export function isVirtualLocation(place: Place | null | undefined): boolean {
  return place?.["@type"] === "VirtualLocation";
}

/**
 * The city a `Place` states, as its `addressLocality`, or undefined where it states none —
 * because it carries no address, or carries the whole address as one unstructured string.
 *
 * This is the field a Source states a city in, kept apart from `locationOf` below because the
 * two answer different questions: `locationOf` produces the human-readable `location` the Diary
 * renders, and this produces the one field a Bay Area criterion can be applied to. Reading the
 * city back out of the rendered string would mean parsing something this module just built.
 */
export function localityOf(
  place: Place | null | undefined,
): string | undefined {
  if (place === null || place === undefined) {
    return undefined;
  }

  return typeof place.address === "string"
    ? undefined
    : trimmedText(place.address?.addressLocality);
}

/**
 * Where, in words. A `Place` names either a venue ("Exploratorium") or an obfuscated area
 * ("San Francisco, CA") — Luma hides the address of an Event until someone registers — and the
 * locality is added only where the name does not already carry it.
 */
export function locationOf(
  place: Place | null | undefined,
): string | undefined {
  if (place === null || place === undefined) {
    return undefined;
  }

  if (isVirtualLocation(place)) {
    return ONLINE_EVENT_LOCATION;
  }

  const name = trimmedText(place.name);
  const locality = localityOf(place);

  if (name === undefined) {
    return locality;
  }

  return locality === undefined || name.includes(locality)
    ? name
    : `${name}, ${locality}`;
}

/**
 * The wrapper, and nothing about the items: each parser validates its own `item` shape, because
 * what an Event must state differs by Source — Luma's `organizer` is its whole statement of
 * Attendance, and Cerebral Valley's list states no organizer at all.
 */
const itemListSchema = z.looseObject({
  "@type": z.literal("ItemList"),
  itemListElement: z.array(z.unknown()),
});

export type JsonLdItemList = z.infer<typeof itemListSchema>;

export type ItemListResult =
  | { readonly success: true; readonly list: JsonLdItemList }
  | { readonly success: false; readonly batch: EventBatch };

/**
 * Finds the page's JSON-LD `ItemList`, or says why there is none to read.
 *
 * Never throws: a page with no list at all, or with JSON-LD that stopped being JSON, is one
 * rejection rather than an error that aborts a run before it can say why. Per CLAUDE.md,
 * scraped data is hostile — the payload crosses a Zod schema on the way in, and one that has
 * changed shape is rejected naming the field.
 *
 * A page carries other JSON-LD too — a calendar's own `Organization`, a `BreadcrumbList`, the
 * `CollectionPage` Cerebral Valley sends — which is not what this reads and not a reason to
 * stop. Only a block whose `@type` is `ItemList` is validated; the first one wins.
 */
export function findJsonLdItemList(html: string): ItemListResult {
  for (const match of html.matchAll(LD_JSON_PATTERN)) {
    let payload: unknown;
    try {
      payload = JSON.parse(match[1]!);
    } catch {
      return {
        success: false,
        batch: rejectedBatch(
          "ld+json",
          "an embedded JSON-LD block was not valid JSON",
          match[1],
        ),
      };
    }

    if (
      typeof payload !== "object" ||
      payload === null ||
      (payload as Record<string, unknown>)["@type"] !== "ItemList"
    ) {
      continue;
    }

    const parsed = itemListSchema.safeParse(payload);

    if (!parsed.success) {
      // A failed safeParse always carries at least one issue.
      const issue = parsed.error.issues[0]!;
      return {
        success: false,
        batch: rejectedBatch(issueField(issue), issue.message, payload),
      };
    }

    return { success: true, list: parsed.data };
  }

  return {
    success: false,
    batch: rejectedBatch(
      "ItemList",
      "no JSON-LD ItemList of Events found in the page",
      html,
    ),
  };
}
