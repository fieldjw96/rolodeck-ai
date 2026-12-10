"use client";

import { useEffect, useId, useState, type KeyboardEvent } from "react";

import { EMPLOYMENT_TYPE_LABELS } from "../../db/employment-type-labels";
import { NOT_STATED_STAGE } from "../../db/not-stated-stage";
import type { CompanyLinks, Founder } from "../../db/profile-input";
import { sourceLabels } from "./source-labels";
import { SECTOR_LABELS } from "../../db/sector-labels";
import { STAGE_LABELS } from "../../db/stage-labels";
import { formatEventTime } from "./event-time";
import { formatRelativeDate } from "./relative-date";
import { truncatedDescription } from "./row-description";
import styles from "./profile-card.module.css";

/**
 * A Sector or Stage's label, or the raw value where it names none: every caller in this repo
 * passes a value out of `SECTOR_VALUES`/`STAGE_VALUES`, but the prop is typed as a plain
 * `string` so a test fixture may pass anything.
 */
function labelOf(
  value: string,
  labels: Readonly<Record<string, string>>,
): string {
  return Object.hasOwn(labels, value) ? labels[value]! : value;
}

/** One article for the News tab, as the Watchlist reads it off `GET /api/profiles/:id/news`. */
export type NewsTabArticle = {
  id: string;
  title: string;
  url: string;
  /** An ISO instant, same as `published_at` travels on the wire. */
  publishedAt: string;
  sourceName: string;
};

/** One Event for the Events tab, as the Watchlist reads it off
 * `GET /api/profiles/:id/events`. */
export type EventsTabEvent = {
  id: string;
  name: string;
  url: string;
  /** A calendar date, `YYYY-MM-DD`, same as `start_date`/`end_date` travel on the wire. */
  startDate: string;
  /** The stated start, `HH:MM` on a 24-hour clock in the Event's own local time. Null where
   * the Event's Source stated only a date. */
  startTime: string | null;
  endDate: string | null;
  location: string | null;
};

/** The News tab's state: the card fetches nothing itself, so whoever passes this prop owns
 * the request and hands the card whichever of these it has reached. */
export type NewsTabState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; items: readonly NewsTabArticle[] };

/** The Events tab's state, the same shape `NewsTabState` is for the same reason. */
export type EventsTabState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; items: readonly EventsTabEvent[] };

/** One Open role for the Roles tab, as `GET /api/profiles/:id/roles` sends it. */
export type RolesTabRole = {
  title: string;
  location: string | null;
  employmentType: string;
  isInternship: boolean;
  url: string;
  /** An ISO instant, or null where the board stated no date. */
  postedAt: string | null;
};

/**
 * The Roles tab's state. Unlike `NewsTabState` and `EventsTabState`, the card fetches this
 * itself rather than being handed it: the Deck never "opens" a card the way the Watchlist's
 * Dialog does, so there is no caller in common for the two to share a fetch with, and fetching
 * on the Roles tab's own first selection is cheaper than fetching for every card dealt or
 * listed, most of which are never opened to it. See the Ticket's own note on this.
 */
export type RolesTabState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ready";
      items: readonly RolesTabRole[];
      /** Whether the Company Profile or a Sibling has a `job_boards` row at all, which is what
       * tells the tab's two empty states apart. */
      hasBoard: boolean;
    };

/** This company's open-role counts, for the "Hiring" badge. The Deck and the Watchlist already
 * read this off `GET /api/profiles`, so the card is handed it rather than fetching it itself —
 * unlike the Roles tab's own detail, which is not part of that payload. */
export type HiringBadgeData = {
  open: number;
  internships: number;
};

type ProfileCardProps = {
  /** The Company Profile's id: what the Roles tab fetches by. */
  id: string;
  name: string;
  sector: string;
  stage: string;
  /** Absent where a caller has none to pass, and then the card renders without one rather than
   * with a gap where one would be. On the compact card, a description past
   * `ROW_DESCRIPTION_LIMIT` (`lib/ui/row-description.ts`) is cut and given a "More" control,
   * the same way Search's own rows cut theirs; the full card always shows the whole of it. */
  description?: string;
  /** Not every Source states a location, so the field is left off the card rather than
   * shown blank, matching how `description` above is handled. */
  location?: string | null;
  /** The company's own site, the first of its links on the Contact tab. */
  website?: string | null;
  /** The people a Source states are behind the company. Null or absent when it stated nobody,
   * which is never the same claim as a company with no founders: see `founderListSchema`. */
  founders?: readonly Founder[] | null;
  /** The company's own links beyond `website`. Null or absent when the Source stated none. */
  links?: CompanyLinks | null;
  /**
   * Every Source that found this company: the distinct `source` of the Company Profile dealt and
   * of each of its Siblings, which `readDeckPage` and the Watchlist both send. Absent where a
   * caller has none to pass, and then the Company tab says nothing about Sources rather than
   * claiming the company was found once. See docs/adr/0028.
   */
  sources?: readonly string[];
  /** The Deck's card is the page's only subject and carries its `h1`; the Watchlist's cards
   * sit under a heading of their own, so theirs are one level down. */
  headingLevel: 1 | 2;
  /** The Watchlist's grid variant: the same card, tighter, with a smaller name, and none of
   * the full card's founder strip or tabs. */
  compact?: boolean;
  /** A News tab after Contact, present exactly when this is passed. The Deck passes neither
   * this nor `events`, so its card keeps its three tabs; the Watchlist's Dialog passes both. */
  news?: NewsTabState;
  /** An Events tab after Contact (and after News, where both are passed), present exactly
   * when this is passed. */
  events?: EventsTabState;
  /** This company's open-role counts, for the "Hiring" badge on both the compact and the full
   * card. Absent where a caller has none to pass, and then no badge is shown. */
  hiring?: HiringBadgeData;
};

/**
 * One Profile as a card. Shared by the Deck and the Watchlist so the two cannot drift: the
 * Ticket asks for a Watchlist "consistent with the Deck's card", and this is that consistency
 * expressed as a single component rather than as two stylesheets that happen to agree.
 *
 * Mostly a presentation component — it renders what it is handed, and the only state it holds
 * besides the Roles tab is which tab is open, a caller that wants every Profile to open on
 * Company giving each Profile its own `key`. The one exception is the Roles tab, which the
 * full card fetches itself, by `id`, the first time it is selected: see `RolesTabState`.
 */
export function ProfileCard(props: ProfileCardProps) {
  return props.compact === true ? (
    <CompactCard {...props} />
  ) : (
    <FullCard {...props} />
  );
}

/** The Watchlist's card, exactly as it was before the full card grew tabs, plus a description
 * cut and expanded the same way Search's own rows are: see `ROW_DESCRIPTION_LIMIT`. */
function CompactCard({
  name,
  sector,
  stage,
  description,
  location,
  headingLevel,
  hiring,
}: ProfileCardProps) {
  const Heading = headingLevel === 1 ? "h1" : "h2";
  const [expanded, setExpanded] = useState(false);
  // Blank after trimming reads the same as absent: nothing is shown and no gap is left where a
  // description would have been.
  const trimmedDescription = description?.trim();
  const truncated =
    trimmedDescription === undefined || trimmedDescription.length === 0
      ? null
      : truncatedDescription(trimmedDescription);
  const whole = truncated === null || expanded;

  return (
    <article className={`${styles.card} ${styles.compact}`}>
      <Heading className={styles.name}>{name}</Heading>

      {hiring === undefined ? null : <HiringBadge hiring={hiring} />}

      {trimmedDescription === undefined ||
      trimmedDescription.length === 0 ? null : (
        <p className={styles.description}>
          {whole ? trimmedDescription : truncated}
          {truncated === null ? null : (
            <>
              {" "}
              <button
                type="button"
                className={styles.expand}
                aria-expanded={expanded}
                // Named per company, the same reason Search's own expand control is: a grid of
                // these would otherwise be many buttons all called "More".
                aria-label={
                  expanded
                    ? `Shorten the description of ${name}`
                    : `Show the whole description of ${name}`
                }
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? "Less" : "More"}
              </button>
            </>
          )}
        </p>
      )}

      <dl className={styles.meta}>
        <div className={styles.field}>
          <dt className={styles.fieldLabel}>Sector</dt>
          <dd className={styles.fieldValue}>
            {labelOf(sector, SECTOR_LABELS)}
          </dd>
        </div>
        <div className={styles.field}>
          <dt className={styles.fieldLabel}>Stage</dt>
          <StageValue stage={stage} className={styles.fieldValue} />
        </div>
        {location === null || location === undefined ? null : (
          <div className={styles.field}>
            <dt className={styles.fieldLabel}>Location</dt>
            <dd className={styles.fieldValue}>{location}</dd>
          </div>
        )}
      </dl>
    </article>
  );
}

/**
 * A stage the Source never stated reads as that, in words and set apart, rather than as a slug
 * that looks like one more stage. See docs/adr/0015.
 */
function StageValue({
  stage,
  className,
}: {
  stage: string;
  className: string | undefined;
}) {
  return stage === NOT_STATED_STAGE ? (
    <dd className={`${className} ${styles.notStated}`}>
      {labelOf(stage, STAGE_LABELS)}
    </dd>
  ) : (
    <dd className={className}>{labelOf(stage, STAGE_LABELS)}</dd>
  );
}

/**
 * The words a Source's own `links.sourcePage` reads as on the Company tab's "View on …" link.
 * Keyed by the URL prefix that page lives under, since a Profile carries the page itself and not
 * which Source wrote it. A small map rather than a shared `SOURCE_LABELS`: nothing else in this
 * repo names a Source for display yet.
 */
const SOURCE_PAGE_LABELS: ReadonlyArray<
  readonly [prefix: string, label: string]
> = [["https://speedrun.a16z.com/", "a16z speedrun"]];

/** "View on a16z speedrun", or the generic "View source page" for a URL no entry recognises —
 * which nothing in this repo writes today, but a prefix lookup should still have an answer for. */
function sourcePageLabel(url: string): string {
  const entry = SOURCE_PAGE_LABELS.find(([prefix]) => url.startsWith(prefix));
  return entry === undefined ? "View source page" : `View on ${entry[1]}`;
}

type Tab = "company" | "team" | "roles" | "contact" | "news" | "events";

const TAB_LABELS: Record<Exclude<Tab, "roles">, string> = {
  company: "Company",
  team: "Team",
  contact: "Contact",
  news: "News",
  events: "Events",
};

/**
 * How long the Roles tab waits for `GET /api/profiles/:id/roles` before treating the request as
 * failed. This route reads only this repo's own Postgres — no Ashby, Greenhouse or Lever call
 * sits behind it — so a same-origin DB read that has not answered in five seconds is hung, not
 * slow, and `fetchRoles` aborts it rather than leaving the tab on `LOADING_ROLES_TAB_MESSAGE`.
 */
export const ROLES_FETCH_TIMEOUT_MS = 5_000;

/** The open card's own fetch, unlike News and Events: see `RolesTabState`. Aborted at
 * `ROLES_FETCH_TIMEOUT_MS` by the caller's `AbortSignal`, so a `fetch` that never settles still
 * rejects instead of hanging the tab forever. */
async function fetchRoles(
  profileId: string,
  signal: AbortSignal,
): Promise<{ items: RolesTabRole[]; hasBoard: boolean }> {
  const url = `/api/profiles/${profileId}/roles`;
  const response = await fetch(url, { signal });

  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}`);
  }

  const body = (await response.json()) as {
    roles: {
      title: string;
      location: string | null;
      employment_type: string;
      is_internship: boolean;
      url: string;
      posted_at: string | null;
    }[];
    has_board: boolean;
  };

  return {
    items: body.roles.map((role) => ({
      title: role.title,
      location: role.location,
      employmentType: role.employment_type,
      isInternship: role.is_internship,
      url: role.url,
      postedAt: role.posted_at,
    })),
    hasBoard: body.has_board,
  };
}

function FullCard({
  id,
  name,
  sector,
  stage,
  description,
  location,
  website,
  founders,
  links,
  sources,
  headingLevel,
  news,
  events,
  hiring,
}: ProfileCardProps) {
  const Heading = headingLevel === 1 ? "h1" : "h2";
  const stated = founders ?? [];
  // A Profile with no founders has no Team tab at all, rather than one that opens on nothing.
  // Roles always has one, after Team, per the Ticket: there is always something to say about a
  // company's open roles, even if it is "no job board found". News and Events follow Contact,
  // each present exactly when its prop is passed: the Deck passes neither, so its card is
  // otherwise unaffected.
  const tabs: Tab[] = [
    "company",
    ...(stated.length > 0 ? (["team"] as const) : []),
    "roles",
    "contact",
    ...(news === undefined ? [] : (["news"] as const)),
    ...(events === undefined ? [] : (["events"] as const)),
  ];
  const [selected, setSelected] = useState<Tab>("company");
  const reactId = useId();
  const tabId = (tab: Tab) => `${reactId}-tab-${tab}`;
  const panelId = (tab: Tab) => `${reactId}-panel-${tab}`;

  const [rolesState, setRolesState] = useState<RolesTabState>({
    status: "loading",
  });

  // Fetched the first time the Roles tab is selected, rather than on mount: the Deck never
  // "opens" a card the way the Watchlist's Dialog does, so most dealt cards would spend a
  // request on a tab nobody looks at. Gated on `rolesState.status` rather than a "has a fetch
  // ever started" latch, which is what let a cancelled fetch stick the tab on
  // `LOADING_ROLES_TAB_MESSAGE` forever: leaving Roles for another tab mid-fetch cancels this
  // effect, but a latch never cleared on cancellation refused to let a later reselect start a
  // second one, and cleanup never moved `rolesState` off `loading` either. Keying on the status
  // instead means a reselect after a cancellation starts a fresh fetch, while a `ready` or
  // `error` state reached by any attempt still skips every later reselect. `id` never actually
  // changes under one mount — every caller keys the card by it — so this never straddles two
  // Profiles.
  useEffect(() => {
    if (selected !== "roles" || rolesState.status !== "loading") {
      return;
    }

    let active = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      ROLES_FETCH_TIMEOUT_MS,
    );

    fetchRoles(id, controller.signal)
      .then(({ items, hasBoard }) => {
        if (active) {
          setRolesState({ status: "ready", items, hasBoard });
        }
      })
      .catch((error: unknown) => {
        console.error(error);
        if (active) {
          setRolesState({ status: "error" });
        }
      })
      .finally(() => {
        clearTimeout(timeoutId);
      });

    return () => {
      active = false;
      controller.abort();
      clearTimeout(timeoutId);
    };
  }, [selected, id, rolesState.status]);

  // The WAI-ARIA tabs pattern: one stop in the tab order, the arrow keys (and Home and End)
  // moving between tabs, and selection following focus. `preventDefault` is also what tells
  // the Deck's own arrow-key listener that this key was a tab change and not a Keep or Pass.
  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const index = tabs.indexOf(selected);
    const target =
      event.key === "ArrowRight"
        ? tabs[(index + 1) % tabs.length]
        : event.key === "ArrowLeft"
          ? tabs[(index - 1 + tabs.length) % tabs.length]
          : event.key === "Home"
            ? tabs[0]
            : event.key === "End"
              ? tabs[tabs.length - 1]
              : undefined;

    if (target === undefined) {
      return;
    }

    event.preventDefault();
    setSelected(target);
    document.getElementById(tabId(target))?.focus();
  }

  return (
    <article className={styles.card}>
      <header className={styles.header}>
        <Heading className={`${styles.name} ${styles.displayName}`}>
          {name}
        </Heading>
        {description === undefined ? null : (
          <p className={styles.tagline}>{firstSentence(description)}</p>
        )}
        {hiring === undefined ? null : <HiringBadge hiring={hiring} />}
      </header>

      {stated.length === 0 ? null : (
        <div className={styles.strip}>
          <ul className={styles.stack} aria-label="Founders">
            {stated.map((founder, index) => (
              <li key={index} className={styles.stackItem}>
                <Initials name={founder.name} labelled />
              </li>
            ))}
          </ul>
          <p className={styles.headcount}>
            {countOf(stated.length, "founder")}
          </p>
        </div>
      )}

      <div role="tablist" aria-label={`About ${name}`} className={styles.tabs}>
        {tabs.map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            id={tabId(tab)}
            aria-controls={panelId(tab)}
            aria-selected={tab === selected}
            tabIndex={tab === selected ? 0 : -1}
            className={styles.tab}
            onClick={() => setSelected(tab)}
            onKeyDown={onTabKeyDown}
          >
            {tab === "roles" ? rolesTabLabel(rolesState) : TAB_LABELS[tab]}
          </button>
        ))}
      </div>

      {tabs.map((tab) => (
        <div
          key={tab}
          role="tabpanel"
          id={panelId(tab)}
          aria-labelledby={tabId(tab)}
          hidden={tab !== selected}
          className={styles.panel}
        >
          {tab === "company" ? (
            <CompanyPanel
              description={description}
              sector={sector}
              stage={stage}
              location={location}
              links={links}
              sources={sources}
            />
          ) : tab === "team" ? (
            <TeamPanel founders={stated} />
          ) : tab === "roles" ? (
            <RolesPanel state={rolesState} />
          ) : tab === "contact" ? (
            <ContactPanel website={website} links={links} founders={stated} />
          ) : tab === "news" ? (
            // `tabs` only ever includes "news" when `news` is passed.
            <NewsPanel state={news!} />
          ) : (
            // `tabs` only ever includes "events" when `events` is passed.
            <EventsPanel state={events!} />
          )}
        </div>
      ))}
    </article>
  );
}

function CompanyPanel({
  description,
  sector,
  stage,
  location,
  links,
  sources,
}: {
  description: string | undefined;
  sector: string;
  stage: string;
  location: string | null | undefined;
  links: CompanyLinks | null | undefined;
  sources: readonly string[] | undefined;
}) {
  const listedBy = sources === undefined ? [] : sourceLabels(sources);
  return (
    <>
      <dl className={styles.figures}>
        <div className={styles.figure}>
          <dt className={styles.fieldLabel}>Stage</dt>
          <StageValue stage={stage} className={styles.figureValue} />
        </div>
        {location === null || location === undefined ? null : (
          <div className={styles.figure}>
            <dt className={styles.fieldLabel}>Location</dt>
            <dd className={styles.figureValue}>{location}</dd>
          </div>
        )}
      </dl>

      {/* The longer description, in full, where the header could only carry its first
          sentence. One that is a single sentence already reads whole in the header, so the
          panel does not repeat it and the figures lead straight into the sectors. */}
      {description === undefined ||
      firstSentence(description) === description.trim() ? null : (
        <p className={styles.longDescription}>{description.trim()}</p>
      )}

      <ul className={styles.chips} aria-label="Sectors">
        <li className={styles.chip}>{labelOf(sector, SECTOR_LABELS)}</li>
      </ul>

      {/* Which lists found the company, named once however many of their rows the Catalogue
          holds: three Sources agreeing is a fact about the company, and the collapse that deals
          one card per company is exactly what used to hide it. See docs/adr/0028. */}
      {listedBy.length === 0 ? null : (
        <p className={styles.listedBy}>Listed by: {listedBy.join(", ")}</p>
      )}

      {links?.sourcePage === undefined ? null : (
        <LinkChips
          links={[
            {
              label: sourcePageLabel(links.sourcePage),
              href: links.sourcePage,
            },
          ]}
          label="Source"
        />
      )}
    </>
  );
}

/**
 * The header's one line: a Profile stores one description, which for a Source like YC is a
 * paragraph, so the header takes its first sentence and the Company panel carries the rest.
 * A sentence ends at `.`, `!` or `?` followed by whitespace; a description with no such break
 * is one sentence, returned whole.
 */
export function firstSentence(description: string): string {
  const trimmed = description.trim();
  const end = /[.!?](?=\s)/.exec(trimmed);
  return end === null ? trimmed : trimmed.slice(0, end.index + 1);
}

function TeamPanel({ founders }: { founders: readonly Founder[] }) {
  return (
    <ul className={styles.people}>
      {founders.map((founder, index) => (
        <li key={index} className={styles.person}>
          <Initials name={founder.name} />
          {/* Name, then role, then biography, each only where stated: an empty biography
              leaves no gap where it would have been. */}
          <div className={styles.personText}>
            <p className={styles.personName}>{founder.name}</p>
            {founder.role === undefined ? null : (
              <p className={styles.personRole}>{founder.role}</p>
            )}
            {founder.bio === undefined ? null : (
              <p className={styles.personBio}>{founder.bio}</p>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * "Hiring · N roles", with "· M internships" appended once there is at least one, or null where
 * there are no open roles at all — which is what tells `HiringBadge` and `CompactCard` not to
 * show one. Exact wording per the Ticket, so a card from the Deck and one from the Watchlist
 * never say this two different ways.
 */
export function hiringBadgeText(hiring: HiringBadgeData): string | null {
  if (hiring.open <= 0) {
    return null;
  }

  const roles = `Hiring · ${hiring.open} roles`;

  return hiring.internships > 0
    ? `${roles} · ${hiring.internships} internships`
    : roles;
}

function HiringBadge({ hiring }: { hiring: HiringBadgeData }) {
  const text = hiringBadgeText(hiring);

  return text === null ? null : <p className={styles.hiringBadge}>{text}</p>;
}

/** "Roles" while the count is not known yet, "Roles (N)" once it is. */
function rolesTabLabel(state: RolesTabState): string {
  return state.status === "ready" ? `Roles (${state.items.length})` : "Roles";
}

export const LOADING_ROLES_TAB_MESSAGE = "Loading Roles…";
export const ROLES_TAB_ERROR_MESSAGE = "Couldn't load Roles.";
export const NO_OPEN_ROLES_MESSAGE =
  "No open roles found on this company's job board";
export const NO_JOB_BOARD_MESSAGE = "No job board found";

/**
 * The Roles tab: this company's open postings, in the order `readOpenRoles` hands them back —
 * newest `postedAt` first. Two empty states rather than one, per the Ticket: a board that lists
 * nothing open reads differently from a company whose site links no board at all, which is what
 * `hasBoard` is for.
 */
function RolesPanel({ state }: { state: RolesTabState }) {
  if (state.status === "loading") {
    return <p className={styles.absent}>{LOADING_ROLES_TAB_MESSAGE}</p>;
  }

  if (state.status === "error") {
    return (
      <p role="alert" className={styles.absent}>
        {ROLES_TAB_ERROR_MESSAGE}
      </p>
    );
  }

  if (state.items.length === 0) {
    return (
      <p className={styles.absent}>
        {state.hasBoard ? NO_OPEN_ROLES_MESSAGE : NO_JOB_BOARD_MESSAGE}
      </p>
    );
  }

  return (
    <ol className={styles.tabItems} aria-label="Roles">
      {state.items.map((role) => (
        <li key={role.url} className={styles.tabItem}>
          <a
            className={styles.headline}
            href={role.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {role.title}
          </a>
          <p className={styles.tabItemMeta}>
            {role.location === null ? null : <span>{role.location}</span>}
            <span>{labelOf(role.employmentType, EMPLOYMENT_TYPE_LABELS)}</span>
            {role.isInternship ? (
              <span className={styles.chip}>Internship</span>
            ) : null}
          </p>
          {role.postedAt === null ? null : (
            <p className={styles.tabItemMeta}>
              Posted {formatRelativeDate(role.postedAt)}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}

function ContactPanel({
  website,
  links,
  founders,
}: {
  website: string | null | undefined;
  links: CompanyLinks | null | undefined;
  founders: readonly Founder[];
}) {
  const companyLinks = [
    { label: "Website", href: website },
    { label: "LinkedIn", href: links?.linkedin },
    { label: "X", href: links?.twitter },
    { label: "GitHub", href: links?.github },
  ].filter(isStated);

  return (
    <>
      {companyLinks.length === 0 ? (
        <p className={styles.absent}>No company links stated.</p>
      ) : (
        <LinkChips links={companyLinks} label="Company links" />
      )}

      {founders.length === 0 ? null : (
        <ul className={styles.people}>
          {founders.map((founder, index) => {
            const founderLinks = [
              { label: "LinkedIn", href: founder.linkedin },
              { label: "X", href: founder.twitter },
            ].filter(isStated);

            return (
              <li key={index} className={styles.contact}>
                <p className={styles.personName}>{founder.name}</p>
                {founderLinks.length === 0 ? (
                  <p className={styles.absent}>No public profile stated.</p>
                ) : (
                  <LinkChips
                    links={founderLinks}
                    label={`${founder.name}'s links`}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

type StatedLink = { label: string; href: string };

function isStated(link: {
  label: string;
  href: string | null | undefined;
}): link is StatedLink {
  return link.href !== null && link.href !== undefined;
}

function LinkChips({
  links,
  label,
}: {
  links: readonly StatedLink[];
  label: string;
}) {
  return (
    <ul className={styles.chips} aria-label={label}>
      {links.map((link) => (
        <li key={link.label}>
          <a
            className={`${styles.chip} ${styles.linkChip}`}
            href={link.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {link.label}
          </a>
        </li>
      ))}
    </ul>
  );
}

export const LOADING_NEWS_TAB_MESSAGE = "Loading News…";
export const NEWS_TAB_ERROR_MESSAGE = "Couldn't load News.";
export const EMPTY_NEWS_TAB_MESSAGE = "No News about this company yet.";

/** Dates in UTC and a fixed locale, matching `app/(app)/news`'s own formatting, so an article's
 * date reads the same wherever it is shown. */
const ARTICLE_DATE = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

/**
 * The News tab: this company's articles, in the order the card is handed them — newest first,
 * per `readNewsForProfile`. The card fetches nothing, so loading and error are states the
 * caller reached and passed in, not anything this renders a request for.
 */
function NewsPanel({ state }: { state: NewsTabState }) {
  if (state.status === "loading") {
    return <p className={styles.absent}>{LOADING_NEWS_TAB_MESSAGE}</p>;
  }

  if (state.status === "error") {
    return (
      <p role="alert" className={styles.absent}>
        {NEWS_TAB_ERROR_MESSAGE}
      </p>
    );
  }

  if (state.items.length === 0) {
    return <p className={styles.absent}>{EMPTY_NEWS_TAB_MESSAGE}</p>;
  }

  return (
    <ol className={styles.tabItems} aria-label="News">
      {state.items.map((item) => (
        <li key={item.id} className={styles.tabItem}>
          <a
            className={styles.headline}
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {item.title}
          </a>
          <p className={styles.tabItemMeta}>
            <span>{item.sourceName}</span>
            <time dateTime={item.publishedAt}>
              {ARTICLE_DATE.format(new Date(item.publishedAt))}
            </time>
          </p>
        </li>
      ))}
    </ol>
  );
}

export const LOADING_EVENTS_TAB_MESSAGE = "Loading Events…";
export const EVENTS_TAB_ERROR_MESSAGE = "Couldn't load Events.";
export const EMPTY_EVENTS_TAB_MESSAGE = "No upcoming Events for this company.";

/** Event dates are calendar dates, not instants, so they are formatted in UTC, matching
 * `app/(app)/diary`'s own formatting: formatting `2026-09-15` in the viewer's own zone would
 * show the 14th anywhere west of Greenwich. */
const EVENT_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});

const formatEventDate = (isoDate: string): string =>
  EVENT_DATE.format(new Date(`${isoDate}T00:00:00Z`));

/** The Events tab: this company's upcoming Events, in the order the card is handed them —
 * soonest first, per `readEventsForProfile`. */
function EventsPanel({ state }: { state: EventsTabState }) {
  if (state.status === "loading") {
    return <p className={styles.absent}>{LOADING_EVENTS_TAB_MESSAGE}</p>;
  }

  if (state.status === "error") {
    return (
      <p role="alert" className={styles.absent}>
        {EVENTS_TAB_ERROR_MESSAGE}
      </p>
    );
  }

  if (state.items.length === 0) {
    return <p className={styles.absent}>{EMPTY_EVENTS_TAB_MESSAGE}</p>;
  }

  return (
    <ol className={styles.tabItems} aria-label="Events">
      {state.items.map((item) => (
        <li key={item.id} className={styles.tabItem}>
          <p className={styles.tabItemWhen}>
            {/* The start, written exactly as `app/(app)/diary` writes it and through the same
                formatter: the date, then the stated time where there is one. */}
            <time
              dateTime={
                item.startTime === null
                  ? item.startDate
                  : `${item.startDate}T${item.startTime}`
              }
            >
              {formatEventDate(item.startDate)}
              {item.startTime === null
                ? null
                : ` · ${formatEventTime(item.startTime)}`}
            </time>
            {item.endDate === null || item.endDate === item.startDate ? null : (
              <>
                {" – "}
                <time dateTime={item.endDate}>
                  {formatEventDate(item.endDate)}
                </time>
              </>
            )}
          </p>
          <a
            className={styles.headline}
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {item.name}
          </a>
          {item.location === null ? null : (
            <p className={styles.tabItemMeta}>{item.location}</p>
          )}
        </li>
      ))}
    </ol>
  );
}

/**
 * A founder as a circle of initials. Never a photograph: no avatar is stored or fetched, by
 * decision. In the founder strip the circle is the only mention of the person, so it carries
 * their name; in the Team panel the name is written beside it, so the circle is decoration.
 */
function Initials({
  name,
  labelled = false,
}: {
  name: string;
  labelled?: boolean;
}) {
  return labelled ? (
    <span className={styles.initials} role="img" aria-label={name}>
      {initialsOf(name)}
    </span>
  ) : (
    <span className={styles.initials} aria-hidden="true">
      {initialsOf(name)}
    </span>
  );
}

/**
 * At most two letters from the stated name: the first letter of its first word and of its
 * last. Words with no letter in them, such as an initial's stray punctuation, are skipped.
 */
export function initialsOf(name: string): string {
  const letters = name
    .split(/\s+/)
    .map((word) => word.match(/\p{L}/u)?.[0])
    .filter((letter): letter is string => letter !== undefined);
  const first = letters[0];
  const last = letters.length > 1 ? letters[letters.length - 1] : undefined;

  return `${first ?? ""}${last ?? ""}`.toUpperCase();
}

function countOf(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}
