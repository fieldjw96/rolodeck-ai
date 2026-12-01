import { z } from "zod";

import { parseEventInput, type EventInput } from "../../db/event-input";
import type { IngestRejection } from "../../db/profile-input";
import { BAY_AREA_TIME_ZONE, isBayArea } from "../location/bay-area";
import { issueField } from "../zod/issues";
import {
  findJsonLdItemList,
  isVirtualLocation,
  localityOf,
  locationOf,
  placeSchema,
  trimmedText,
  type EventBatch,
} from "./json-ld-events";

/**
 * Parses Cerebral Valley's curated list of San Francisco AI events into validated Events.
 *
 * Parsing only: nothing here fetches, and nothing here writes, which is what lets this be
 * tested offline against `db/fixtures/cerebral-valley-sf.html`. Fetching is
 * `scripts/ingest-events.ts` through `lib/ingest/cerebral-valley-run.ts`.
 *
 * **Why this Source exists at all** is docs/adr/0030, which amends the rule the named Luma
 * calendars in `lib/ingest/luma-calendar.ts` are admitted under. In short: every Luma calendar
 * is one community's own list, and this is one curated cross-host list — the densest daily
 * statement of what is on in the Bay Area, naming Events on Luma, Eventbrite, Meetup and AWS
 * alike. It is a recorded exception and not a precedent for crawling: one page, one city, and
 * the conditions the ADR sets out.
 *
 * **It names no organizer.** The list states an Event's name, URL, start, end and `Place` and
 * nothing about who is putting it on, so every Event this produces arrives with no attendees.
 * Attendance for the luma.com Events comes from each Event's own page, read by
 * `lib/ingest/luma-event-hosts.ts` and matched by `matchHostsToProfiles` there — never inferred
 * from a title or a description, per CONTEXT.md.
 *
 * **It lists some Events twice**, under two URLs: the workshop that runs on Luma and on AWS's own
 * builder site is two `ListItem`s with one title, one minute and one venue, and a Luma calendar
 * may list a third. Every one of those is written — they are one Source's two statements, or two
 * Sources', and `persistEvents` is idempotent on `(source, external_id)` — and they are one
 * Event where they are read, by docs/adr/0033's rules in `lib/ingest/event-identity.ts`.
 *
 * `robots.txt` (`cerebralvalley.ai/robots.txt`), checked with `curl` on 2026-11-30 before the
 * capture: the `User-agent: *` group allows `/` and disallows `/auth/`, `/api/`,
 * `/profile/create`, `/events/~/`, `/showcase/~/`, `/*.json$` and a list of URLs carrying
 * particular query parameters (`autoMessage`, `invitation`, `invitationId`, `applicationId`,
 * `preview`, `teamId`, `modalCloseUrl`, `backUrl`). `/events/san-francisco` is none of them, and
 * it is the one path this Source requests. `cerebralvalley.ai/terms` is a 404 — the site
 * publishes no terms of use to be bound by beyond `robots.txt`.
 *
 * Per CLAUDE.md, scraped data is hostile: the payload crosses a Zod schema on the way in, and
 * one that has changed shape is rejected naming the field.
 */

export const CEREBRAL_VALLEY_SOURCE = "cerebral-valley-sf";

/**
 * The one page this Source reads. One city, per docs/adr/0030: Cerebral Valley publishes other
 * cities and an `/events` index, and neither is in scope — the Deck is Bay Area startups, and
 * the index is a discovery page by another name.
 */
export const CEREBRAL_VALLEY_SF_URL =
  "https://cerebralvalley.ai/events/san-francisco";

/**
 * One listed Event. Loose about everything this parser does not read — `description`,
 * `eventStatus`, `eventAttendanceMode`, `position`.
 *
 * No `organizer`, and deliberately not `.nullish()` either: the list has never carried one, and
 * a field this parser never reads has no business appearing in the schema that documents what
 * the Source states.
 *
 * `startDate` and `endDate` are full ISO datetimes with an offset, which for this Source is
 * always `Z`. The schema accepts any offset rather than demanding `Z`, because a list that
 * started stating `-08:00` would be stating the same instant and `pacificDateAndTime` reads it
 * correctly either way.
 */
const cerebralValleyEventSchema = z.looseObject({
  "@type": z.literal("Event"),
  url: z.string(),
  name: z.string(),
  startDate: z.iso.datetime({ offset: true }),
  endDate: z.iso.datetime({ offset: true }).nullish(),
  location: placeSchema.nullish(),
});

const listItemSchema = z.looseObject({ item: cerebralValleyEventSchema });

/**
 * The field a non-Bay-Area Event is rejected on: the one the list actually states a city in, so
 * the rejection names where a reader should look rather than naming the Event.
 */
export const CEREBRAL_VALLEY_LOCALITY_FIELD =
  "location.address.addressLocality";

/**
 * Pacific parts of an instant, so the Diary's local-clock rule survives a Source that states
 * UTC.
 *
 * Luma states every time with the Event's own local offset, so `luma-calendar.ts` slices the
 * day and the clock straight out of the string. Cerebral Valley states them in UTC
 * (`2026-12-01T01:00:00.000Z`), and slicing *that* would put a San Francisco Monday-evening
 * drinks on Tuesday at 01:00 — wrong on both fields. So the instant is converted into
 * `BAY_AREA_TIME_ZONE` first, which is the clock the people in the room are reading.
 *
 * `formatToParts` rather than a formatted string: the parts are named, so this does not depend
 * on any locale's ordering or separators. `hourCycle: "h23"` is what makes midnight `00`
 * rather than `24`.
 */
const PACIFIC_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: BAY_AREA_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export type LocalDateAndTime = {
  /** `YYYY-MM-DD`, the day a person in the room would call it. */
  readonly date: string;
  /** `HH:MM` on a 24-hour clock. */
  readonly time: string;
};

/**
 * The Bay Area calendar date and clock time an ISO instant falls on. The timestamp has already
 * been validated as a full ISO datetime with an offset, so `Date.parse` cannot answer `NaN`
 * here; it is checked anyway rather than trusted, because this is scraped input and a silent
 * `Invalid Date` would become a rejected `startDate` with no clue in it.
 */
export function pacificDateAndTime(
  timestamp: string,
): LocalDateAndTime | undefined {
  const instant = new Date(timestamp);

  if (Number.isNaN(instant.getTime())) {
    return undefined;
  }

  const parts = new Map(
    PACIFIC_PARTS.formatToParts(instant).map((part) => [part.type, part.value]),
  );

  const year = parts.get("year");
  const month = parts.get("month");
  const day = parts.get("day");
  const hour = parts.get("hour");
  const minute = parts.get("minute");

  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined
  ) {
    return undefined;
  }

  return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

/**
 * Whether the list's own `Place` puts this Event in the Bay Area.
 *
 * An online Event is kept: it states no venue at all rather than a venue far away, and the
 * Diary already reads `ONLINE_EVENT_LOCATION` as exactly that — the same choice the Luma
 * calendars make through `locationOf`.
 *
 * Everything else is judged on `addressLocality` through `isBayArea`, the one criterion the
 * product has. A `Place` that states no locality — no address, or the whole address as one
 * unstructured string — fails it, and that is the intended answer: this Source lists several
 * cities' worth of Events under one roof, and "cannot tell" has to mean "not kept" for the
 * condition in docs/adr/0030 to be worth anything.
 */
function isBayAreaPlace(
  place: z.infer<typeof placeSchema> | null | undefined,
): boolean {
  if (isVirtualLocation(place)) {
    return true;
  }

  return isBayArea(localityOf(place) ?? null);
}

/**
 * Parses the whole list page: finds the JSON-LD `ItemList` — the same document shape every Luma
 * calendar publishes, read by the same `findJsonLdItemList` — and turns every Bay Area Event in
 * it into a validated `EventInput`, or into a rejection naming the field that stopped it.
 *
 * Never throws: a page with no list at all, or with JSON-LD that stopped being JSON, is one
 * rejection rather than an error that aborts the run before it can say why.
 */
export function parseCerebralValleyEvents(html: string): EventBatch {
  const found = findJsonLdItemList(html);

  if (!found.success) {
    return found.batch;
  }

  const events: EventInput[] = [];
  const rejections: IngestRejection[] = [];

  found.list.itemListElement.forEach((element, index) => {
    const parsed = listItemSchema.safeParse(element);

    if (!parsed.success) {
      // A failed safeParse always carries at least one issue.
      const issue = parsed.error.issues[0]!;
      rejections.push({
        field: `itemListElement.${index}.${issueField(issue)}`,
        reason: issue.message,
        raw: element,
      });
      return;
    }

    const event = parsed.data.item;

    if (!isBayAreaPlace(event.location)) {
      rejections.push({
        field: CEREBRAL_VALLEY_LOCALITY_FIELD,
        reason: "is not a Bay Area city, and the Event is not online",
        // The whole item, not just the `Place`: a reader seeing this needs to know which Event
        // was dropped, and the locality alone could belong to any of twenty.
        raw: event,
      });
      return;
    }

    const start = pacificDateAndTime(event.startDate);
    const end =
      event.endDate === null || event.endDate === undefined
        ? undefined
        : pacificDateAndTime(event.endDate);

    const input = parseEventInput({
      // The Event's own page, which is stable across runs and is what the Diary links to. The
      // list states no `@id` of its own, and its `position` is a place in today's ordering
      // rather than an identity — an Event would get a new one tomorrow and be inserted twice.
      externalId: trimmedText(event.url),
      name: trimmedText(event.name),
      startDate: start?.date,
      startTime: start?.time,
      endDate: end?.date,
      // `locationOf` is the Luma calendars' own reading, shared rather than copied, and it is
      // what turns a `VirtualLocation` into `ONLINE_EVENT_LOCATION`.
      location: locationOf(event.location),
      url: trimmedText(event.url),
      // The list states nobody as hosting. Attendance for the luma.com Events is read from each
      // Event's own page afterwards; see the module header.
      attendees: [],
    });

    if (input.success) {
      events.push(input.data);
    } else {
      rejections.push(input.rejection);
    }
  });

  return { events, rejections };
}
