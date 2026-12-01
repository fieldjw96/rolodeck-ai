import { z } from "zod";

import type { IngestRejection } from "../../db/profile-input";

/**
 * Parses one luma.com Event page into the hosts it states, and matches those hosts to Company
 * Profiles already in the Catalogue.
 *
 * Parsing only: nothing here fetches, and nothing here writes, which is what lets this be
 * tested offline against `db/fixtures/luma-event-*.html`. Fetching is
 * `lib/ingest/cerebral-valley-run.ts`, driven by `scripts/ingest-events.ts`.
 *
 * **Why an Event's own page at all.** Cerebral Valley's curated list (docs/adr/0030) states no
 * organizer, so the Events it gives would carry no Attendance. Each Event's luma.com page does
 * state its hosts, and about half of those hosts state a website. That is a statement Luma
 * published, not an inference, which is the only kind of Attendance CONTEXT.md allows. It is
 * read for luma.com Events and no others: Eventbrite's and Meetup's terms prohibit automated
 * access, so those Events are stored without Attendance and their URLs are never requested.
 *
 * `robots.txt` (`luma.com/robots.txt`) is as `lib/ingest/luma-calendar.ts` already records it:
 * the only group is `User-agent: Googlebot`, disallowing `/social-share`, `/in/`, `/company/`
 * and `/session-*`. There is no `User-agent: *` group, so nothing is disallowed to this
 * project's client, and an Event's own `/<slug>` page would be allowed even under Googlebot's
 * rules. Re-checked unchanged on 2026-11-30.
 *
 * **A host is a person as often as it is a company.** Luma's `hosts` are user accounts: the
 * five hosts of the Event captured as `luma-event-ok50sw32` are five named people, four of whom
 * state a company website. That is why the website is what matching leans on rather than the
 * name — see `matchHostsToProfiles` below.
 */

/**
 * The path read out of the page, named once so a rejection can quote the thing that moved.
 * Luma renders with Next.js, so the whole Event is already in the page as JSON for hydration;
 * that is what this reads, rather than the markup, for the reason `luma-calendar.ts` gives for
 * reading JSON-LD.
 */
export const LUMA_HOSTS_PATH = "props.pageProps.initialData.data.hosts";

const NEXT_DATA_PATTERN =
  /<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;

/**
 * Loose at every level, and nothing but the two fields read. A host carries an avatar, a bio, a
 * handful of social handles and an api id, none of which is a company's identity; a Luma
 * redesign that adds or drops any of them must not stop a page being read.
 *
 * `website` is `nullish` because most hosts state none, and a string rather than a URL because
 * what hosts type in that box is not always one — `normaliseWebsiteHost` below is what decides
 * whether it names a host at all.
 */
const hostSchema = z.looseObject({
  name: z.string(),
  website: z.string().nullish(),
});

const nextDataSchema = z.looseObject({
  props: z.looseObject({
    pageProps: z.looseObject({
      initialData: z.looseObject({
        data: z.looseObject({ hosts: z.array(hostSchema) }),
      }),
    }),
  }),
});

/** One host as the page states them, with the website reduced to the only part that identifies. */
export type LumaHost = {
  readonly name: string;
  /** The website's host, normalised, or null where the host states no usable website. */
  readonly websiteHost: string | null;
};

export type LumaHostBatch = {
  readonly hosts: readonly LumaHost[];
  readonly rejections: readonly IngestRejection[];
};

/**
 * A website reduced to its host, exactly as `readCatalogueHealth` in `db/coverage.ts` reduces a
 * Company Profile's `website` in SQL: the scheme dropped, everything from the first `/`
 * dropped, lower-cased, and a leading `www.` stripped. The two have to agree, because this is
 * one half of a comparison whose other half is that expression's output — `http://www.Akkar.com`
 * and `https://akkar.com/team` are the same company saying the same thing.
 *
 * Null where there is nothing to compare: no website stated, a blank one, or text that is not a
 * URL at all. A host whose website cannot be read is not thereby a name match — see rule (b) in
 * `matchHostsToProfiles`, which requires the host to state *no* website rather than an
 * unreadable one.
 */
export function normaliseWebsiteHost(
  website: string | null | undefined,
): string | null {
  const text = website?.trim();

  if (text === undefined || text.length === 0) {
    return null;
  }

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();

  // A scheme that is not the web is not a website. `mailto:hello@acme.com` names a company's
  // domain and still is not a statement of where the company lives, and reading one as though
  // it were would make an Attendance out of an email address.
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") {
    return null;
  }

  // A bare `akkar.com` is what a person types; `URL` needs a scheme to read it as a host.
  const candidate = scheme === undefined ? `https://${text}` : text;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }

  // `hello@acme.com` parses as a username and a host once a scheme is bolted on. A website URL
  // has no userinfo, so anything that does is something else typed into the box.
  if (url.username.length > 0 || url.password.length > 0) {
    return null;
  }

  const host = url.hostname.toLowerCase();

  if (host.length === 0) {
    return null;
  }

  return host.startsWith("www.") ? host.slice(4) : host;
}

/**
 * The hosts one luma.com Event page states.
 *
 * Never throws. A page with no `__NEXT_DATA__`, or whose hydration payload no longer carries
 * `hosts` where it did, is no hosts plus one rejection naming `LUMA_HOSTS_PATH` — which is the
 * honest answer, because the Event itself still came from the list and is still written. Per
 * CLAUDE.md the payload crosses a Zod schema on the way in, and one that has changed shape
 * fails loudly at the edge naming the path rather than propagating an `undefined` into an
 * Attendance.
 */
export function parseLumaEventHosts(html: string): LumaHostBatch {
  const match = NEXT_DATA_PATTERN.exec(html);

  if (match === null) {
    return {
      hosts: [],
      rejections: [
        {
          field: LUMA_HOSTS_PATH,
          reason: "the page carried no __NEXT_DATA__ script to read hosts from",
          raw: html,
        },
      ],
    };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(match[1]!);
  } catch {
    return {
      hosts: [],
      rejections: [
        {
          field: LUMA_HOSTS_PATH,
          reason: "the page's __NEXT_DATA__ was not valid JSON",
          raw: match[1],
        },
      ],
    };
  }

  const parsed = nextDataSchema.safeParse(payload);

  if (!parsed.success) {
    return {
      hosts: [],
      rejections: [
        {
          field: LUMA_HOSTS_PATH,
          reason: "the page's __NEXT_DATA__ states no hosts at that path",
          raw: payload,
        },
      ],
    };
  }

  const hosts = parsed.data.props.pageProps.initialData.data.hosts
    .map((host) => ({
      name: host.name.trim(),
      websiteHost: normaliseWebsiteHost(host.website),
    }))
    .filter((host) => host.name.length > 0);

  return { hosts, rejections: [] };
}

/**
 * A company name reduced to what identity depends on, the TypeScript twin of `nameKeyOf` in
 * `db/schema.ts`: case-folded, with runs of whitespace collapsed and the ends trimmed. See
 * docs/adr/0008.
 *
 * It exists because this comparison happens before any write: `persistEvents` matches an
 * attendee string to `profiles.name_key` in Postgres, but rule (b) below has to decide *whether*
 * to hand it one at all, and that decision is made in TypeScript against rows already read.
 * `lib/ingest/luma-event-hosts.test.ts` holds the two to the same answers, the way
 * `db/deck-ranking.test.ts` does for `cityOf`.
 */
export function nameKeyOfText(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * The curator itself. Cerebral Valley hosts some of the Events on its own list, and a Company
 * Profile could one day carry that name; it is still not news that the list's publisher is at
 * an Event on its own list, and an Attendance saying so would be noise on every card. Matched
 * by name key and by website host, because a host account could state either.
 */
const CEREBRAL_VALLEY_HOST_NAME_KEY = nameKeyOfText("Cerebral Valley");
const CEREBRAL_VALLEY_WEBSITE_HOST = "cerebralvalley.ai";

/**
 * A Company Profile as matching needs it: the name that will be handed to `persistEvents`, and
 * the two fields the rules compare on.
 *
 * `name` is carried alongside `nameKey` rather than derived from it, because `nameKey` is
 * case-folded and the attendee string has to be the Profile's own name as stated. It still
 * matches that Profile at write time: `persistEvents` compares `nameKeyOf(attendee)` to
 * `profiles.name_key`, and `nameKeyOfText(name) === nameKey` by the definition of the column.
 */
export type HostMatchProfile = {
  readonly name: string;
  readonly nameKey: string;
  /** Normalised by the same rule `normaliseWebsiteHost` applies, or null where none is stated. */
  readonly websiteHost: string | null;
};

export type HostMatch = {
  /**
   * The attendee strings to hand `persistEvents`, each a matched Company Profile's own name,
   * distinct and in the order the page stated its hosts.
   */
  readonly attendees: readonly string[];
  /**
   * Hosts whose name matched a Company Profile but whose website did not agree with it, and so
   * are not attendees. Counted rather than listed: it is a measure of how often a namesake
   * nearly became an Attendance, and the names themselves are not the run's business.
   */
  readonly websiteMismatches: number;
};

/**
 * Which of an Event's hosts are a Company Profile, and which only look like one.
 *
 * Pure, and the whole of the matching rule. A host becomes an attendee exactly one of two ways:
 *
 * - **(a)** its website host equals a Company Profile's website host. This is the strong rule
 *   and the one that does the work: it is immune to namesakes, and it is what lets a *person*
 *   hosting — which is what most Luma hosts are — stand for the company whose site they gave.
 * - **(b)** it states no website, and its name key equals a Company Profile's `name_key` whose
 *   website is null. Both halves have to state nothing: a Profile that states a website is a
 *   company that has told us where it lives, and a nameless coincidence must not override it.
 *
 * Everything else is not an attendee. A host whose name matches a Profile while the two
 * websites do not agree — either stating different hosts, or one stating one and the other not
 * — is counted in `websiteMismatches` and dropped. That is the case worth measuring: it is
 * exactly where a name-only match would have invented an Attendance.
 *
 * The curator itself is never an attendee, and is not counted as a mismatch either: it is not a
 * near miss, it is out of scope.
 */
export function matchHostsToProfiles(
  hosts: readonly LumaHost[],
  profiles: readonly HostMatchProfile[],
): HostMatch {
  const attendees = new Set<string>();
  let websiteMismatches = 0;

  for (const host of hosts) {
    const nameKey = nameKeyOfText(host.name);

    if (
      nameKey === CEREBRAL_VALLEY_HOST_NAME_KEY ||
      host.websiteHost === CEREBRAL_VALLEY_WEBSITE_HOST
    ) {
      continue;
    }

    const byWebsite =
      host.websiteHost === null
        ? []
        : profiles.filter(
            (profile) => profile.websiteHost === host.websiteHost,
          );

    if (byWebsite.length > 0) {
      for (const profile of byWebsite) {
        attendees.add(profile.name);
      }
      continue;
    }

    const byName = profiles.filter((profile) => profile.nameKey === nameKey);

    if (byName.length === 0) {
      continue;
    }

    const stateNoWebsite = byName.filter(
      (profile) => profile.websiteHost === null,
    );

    if (host.websiteHost === null && stateNoWebsite.length > 0) {
      for (const profile of stateNoWebsite) {
        attendees.add(profile.name);
      }
      continue;
    }

    websiteMismatches += 1;
  }

  return { attendees: [...attendees], websiteMismatches };
}
