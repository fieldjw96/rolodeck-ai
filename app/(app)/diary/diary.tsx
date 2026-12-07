"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type {
  RelevanceEvidence,
  RelevanceTier,
} from "../../../lib/diary/relevance";
import { formatEventTime } from "../../../lib/ui/event-time";
import { StateNotice } from "../../../lib/ui/state-notice";
import styles from "./diary.module.css";

/** An Event as `GET /api/events` sends it. */
export type DiaryEntry = {
  id: string;
  name: string;
  start_date: string;
  /**
   * The clock time the Event's Source stated it starts at, `HH:MM` in the Event's own local
   * time. Null where the Source stated only a date, and optional because a payload written
   * before the field existed — a mock in `e2e/`, say — states nothing either way, which is the
   * same claim as null.
   */
  start_time?: string | null;
  end_date: string | null;
  location: string | null;
  url: string;
  important: boolean;
  kept_companies: string[];
  /**
   * How this Event relates to the reader's Watchlist, per Ticket #457: `confirmed` exactly when
   * `important` is true, otherwise `possible`, `loose` or `none`. Optional for the same reason
   * `start_time` is: a payload written before Ticket #457 states nothing either way. `tierOf`
   * below is the one place that reads this field, and it treats a missing value as `none`
   * unless `important` says otherwise.
   */
  relevance?: RelevanceTier;
  /**
   * Which companies `relevance` is about, and by what evidence. Empty exactly when `relevance`
   * is `none`, or absent on a payload written before Ticket #457.
   */
  matched_companies?: { name: string; evidence: RelevanceEvidence }[];
  past: boolean;
};

type DiaryPage = {
  events: DiaryEntry[];
  /**
   * The reader's number of Kept companies, per Ticket #470. Optional for the same reason
   * `start_time` is: a payload written before this field existed — a mock in `e2e/`, say —
   * states nothing either way. `TieredEvents` below treats a missing value as it always
   * behaved before this field existed: the "Keep a few companies" notice, shown exactly when
   * nothing in the section matched.
   */
  kept_count?: number;
};

type DiaryState =
  | { status: "loading" }
  | { status: "error" }
  | {
      status: "ready";
      events: DiaryEntry[];
      keptCount?: number;
      pastEvents: DiaryEntry[] | null;
      pastLoading: boolean;
      pastError: boolean;
    };

/** A designed empty state rather than a blank list, as on the Deck and the Watchlist. */
export const EMPTY_DIARY_MESSAGE = "No upcoming Events in the Diary.";
export const EMPTY_DIARY_WITH_PAST_MESSAGE = "No Events in the Diary yet.";

export const LOAD_ERROR_MESSAGE = "Couldn't load the Diary.";

export const LOADING_DIARY_MESSAGE = "Loading the Diary…";

/** The words that mark a confirmed Event, so the marking never rests on colour alone. Kept as
 * the confirmed tier's reason text (CLAUDE.md's `Attendance` is the Source's own statement, and
 * this is still the honest way to say one was found) rather than invented Source wording, since
 * `matched_companies` carries no Source for the Diary page to name. */
export const KEPT_ATTENDING_LABEL = "Kept company attending";

export const SHOW_PAST_LABEL = "Show past Events";
export const HIDE_PAST_LABEL = "Hide past Events";

const LOADING_PAST_EVENTS_MESSAGE = "Loading past Events…";
const LOADING_PAST_EVENTS_DETAIL = "Fetching Events from the past.";

/** The headings the past and upcoming Events are grouped under, once the toggle is on. */
export const PAST_EVENTS_HEADING = "Past";
export const UPCOMING_EVENTS_HEADING = "Upcoming";

/** The headings the two hidden tiers are grouped under, once the reveal control is pressed. */
export const LOOSE_EVENTS_HEADING = "Loosely linked";
export const OTHER_EVENTS_HEADING = "Other";

/** Shown instead of the default list when the reader has Kept nothing at all: no Kept company
 * and no stated Sector give the Loose and Possible/Confirmed tiers nothing to match, so
 * everything the reader has is behind the reveal control. Never shown once `kept_count > 0` —
 * see `NO_MATCHING_EVENTS_MESSAGE`, which takes over from here per Ticket #470. */
export const NO_WATCHLIST_MESSAGE =
  "Keep a few companies and the Events they attend show up here";

/** Shown instead of the default list when the reader has Kept companies but none of them
 * matched a confirmed or possible Event in this section, per Ticket #470: the reader has not
 * done nothing, the Diary just has nothing to show them yet. */
export const NO_MATCHING_EVENTS_MESSAGE = "No matching events yet";

// The second line of each designed state, as in the Deck: what it means, or what to do next.
const LOADING_DIARY_DETAIL = "Reading the calendar of startup Events.";
const EMPTY_DIARY_DETAIL =
  "Events arrive when a Source is ingested. The ones a Kept company attends are marked.";
const EMPTY_DIARY_WITH_PAST_DETAIL =
  "Nothing has been ingested from an events Source yet.";
const LOAD_ERROR_DETAIL = "Check your connection, then reload the page.";
const NO_WATCHLIST_DETAIL =
  "Loosely linked and other Events are still there, one click below.";

/** The body of `NO_MATCHING_EVENTS_MESSAGE`, naming how many companies the reader Kept —
 * singular for 1, per Ticket #470's Acceptance Criteria. */
function noMatchingEventsDetail(keptCount: number): string {
  const company = keptCount === 1 ? "company" : "companies";
  const match = keptCount === 1 ? "matches" : "match";
  return `None of your ${keptCount} Kept ${company} ${match} an Event yet. Loosely linked and other Events are one click below.`;
}

/** The words a relevance tier reads as on a card. `none` carries no label at all, per Ticket
 * #458's Acceptance Criteria — a card with nothing matched shows nothing extra. */
const TIER_LABELS: Record<Exclude<RelevanceTier, "none">, string> = {
  confirmed: "Attending",
  possible: "May attend",
  loose: "Loosely linked",
};

/** The one-line reason a matched company earned its tier. `attendance` reuses
 * `KEPT_ATTENDING_LABEL` rather than naming a Source, which `matched_companies` does not carry.
 * `sector` names no Sector either, for the same reason: `RelevanceMatch` in
 * `lib/diary/relevance.ts` carries a company and an evidence kind, never the Sector that
 * qualified it, so this reads "Same Sector" rather than guessing one. */
const EVIDENCE_REASONS: Record<RelevanceEvidence, string> = {
  attendance: KEPT_ATTENDING_LABEL,
  title: "Named in the event title",
  venue: "Named in the event location",
  link: "Linked to the company's own site",
  slug: "Named in the event link",
  sector: "Same Sector",
};

/** At most this many Events of one tier show per day in the revealed section before the rest
 * fold behind a "+N more on <date>" button. The default view's confirmed and possible Events
 * are never capped. */
const EVENTS_PER_DAY_TIER_CAP = 5;

async function fetchDiary(includePast: boolean): Promise<DiaryPage> {
  const url = includePast ? "/api/events?include=past" : "/api/events";
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}`);
  }

  return (await response.json()) as DiaryPage;
}

// Event dates are calendar dates, not instants, so they are formatted in UTC: formatting
// `2026-09-15` in the viewer's own zone would show the 14th anywhere west of Greenwich.
const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
});

const formatDate = (isoDate: string): string =>
  dateFormat.format(new Date(`${isoDate}T00:00:00Z`));

/**
 * When an Event is, in its own local time: the start date, the stated start time where there is
 * one, and the end date where it differs. The time hangs off the start rather than the whole
 * range, because the Source states when the Event begins and this Ticket keeps only that — so a
 * conference reads `Thu, Dec 3, 2026 · 9:00 AM – Sat, Dec 5, 2026`.
 *
 * `dateTime` carries the same statement in machine form: `2026-12-04` on its own where no time
 * was stated, and the local `2026-12-04T18:00` where one was. No offset and no `Z`, because the
 * Event's own zone is not something the Source told us — the time is a clock on a wall.
 */
function EventDates({
  start,
  startTime,
  end,
}: {
  start: string;
  startTime: string | null;
  end: string | null;
}) {
  return (
    <p className={styles.when}>
      <time dateTime={startTime === null ? start : `${start}T${startTime}`}>
        {formatDate(start)}
        {startTime === null ? null : ` · ${formatEventTime(startTime)}`}
      </time>
      {end === null || end === start ? null : (
        <>
          {" – "}
          <time dateTime={end}>{formatDate(end)}</time>
        </>
      )}
    </p>
  );
}

/**
 * Which tier a card marks itself with. `important` is read first and always wins, because the
 * API states it is true exactly when `relevance` is `confirmed` (see `app/api/events/route.ts`)
 * — so a payload from before Ticket #457, which carries `important` but no `relevance`, still
 * reads as `confirmed` rather than falling through to `none`.
 */
function tierOf(event: DiaryEntry): RelevanceTier {
  return event.important ? "confirmed" : (event.relevance ?? "none");
}

/** The names a confirmed card shows: `matched_companies` where it is there, and `kept_companies`
 * for a payload written before Ticket #457, which carries the names but not the matches. */
function confirmedCompanyNames(event: DiaryEntry): string[] {
  const matched = event.matched_companies ?? [];
  return matched.length > 0
    ? matched.map((match) => match.name)
    : event.kept_companies;
}

/**
 * The tier label, matched company name(s) and one-line reason on a card, per Ticket #458's
 * Acceptance Criteria. Never rests on colour alone: each tier carries its own mark, its own
 * label text and its own border style in `diary.module.css`, on top of the shape and size
 * `.important` already gives the confirmed tier.
 */
/** Shown inside the Past section while past events are loading or failed to load. */
function PastSectionNotice({
  loading,
  error,
  onRetry,
}: {
  loading: boolean;
  error: boolean;
  onRetry?: () => void;
}) {
  if (loading) {
    return (
      <StateNotice
        busy
        title={LOADING_PAST_EVENTS_MESSAGE}
        body={LOADING_PAST_EVENTS_DETAIL}
      />
    );
  }

  if (error) {
    return (
      <div>
        <StateNotice
          tone="danger"
          live="alert"
          title={LOAD_ERROR_MESSAGE}
          body={LOAD_ERROR_DETAIL}
        />
        {onRetry ? (
          <div className={styles.retryContainer}>
            <button
              type="button"
              className={styles.retryButton}
              onClick={onRetry}
            >
              Retry
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  return null;
}

function RelevanceBadge({ event }: { event: DiaryEntry }) {
  const tier = tierOf(event);

  if (tier === "confirmed") {
    const names = confirmedCompanyNames(event);

    if (names.length === 0) {
      return null;
    }

    return (
      <p className={styles.flag}>
        <span className={styles.flagMark} aria-hidden="true">
          ★
        </span>
        <span className={styles.tierLabel}>{TIER_LABELS.confirmed}</span>
        <span className={styles.flagLabel}>{KEPT_ATTENDING_LABEL}:</span>{" "}
        {names.join(", ")}
      </p>
    );
  }

  if (tier === "none") {
    return null;
  }

  const matched = event.matched_companies ?? [];

  if (matched.length === 0) {
    return null;
  }

  return (
    <div
      className={`${styles.flag} ${tier === "possible" ? styles.flagPossible : styles.flagLoose}`}
    >
      <p className={styles.tierLabelRow}>
        <span className={styles.flagMark} aria-hidden="true">
          {tier === "possible" ? "◆" : "○"}
        </span>
        <span className={styles.tierLabel}>{TIER_LABELS[tier]}</span>
      </p>
      <ul className={styles.matchList}>
        {matched.map((match, index) => (
          <li key={`${match.name}-${match.evidence}-${index}`}>
            {match.name} — {EVIDENCE_REASONS[match.evidence]}
          </li>
        ))}
      </ul>
    </div>
  );
}

function EventItem({ event }: { event: DiaryEntry }) {
  return (
    <article
      className={
        event.important ? `${styles.event} ${styles.important}` : styles.event
      }
    >
      <EventDates
        start={event.start_date}
        startTime={event.start_time ?? null}
        end={event.end_date}
      />
      <h2 className={styles.name}>
        <a
          className={styles.link}
          href={event.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {event.name}
        </a>
      </h2>
      {event.location === null ? null : (
        <p className={styles.location}>{event.location}</p>
      )}
      <RelevanceBadge event={event} />
    </article>
  );
}

function EventList({ events }: { events: DiaryEntry[] }) {
  return (
    <ol className={styles.list}>
      {events.map((event) => (
        <li key={event.id}>
          <EventItem event={event} />
        </li>
      ))}
    </ol>
  );
}

/** `events`, grouped by `start_date` in the order they already arrive — soonest first for the
 * upcoming list, newest-ending first for the past one — so capping per day never needs to
 * re-sort anything. */
function dateGroupsOf(
  events: readonly DiaryEntry[],
): Array<[string, DiaryEntry[]]> {
  const groups = new Map<string, DiaryEntry[]>();

  for (const event of events) {
    const existing = groups.get(event.start_date);
    if (existing === undefined) {
      groups.set(event.start_date, [event]);
    } else {
      existing.push(event);
    }
  }

  return [...groups.entries()];
}

/**
 * One tier's share of the revealed section, headed and capped at `EVENTS_PER_DAY_TIER_CAP` per
 * day: the rest of that day fold behind a "+N more on <date>" button that expands in place.
 * Renders nothing where `events` is empty, so an all-Keeps reader revealing the control sees
 * only "Other" and a Sectors-only reader sees only "Loosely linked".
 */
function TierGroup({
  heading,
  events,
}: {
  heading: string;
  events: DiaryEntry[];
}) {
  const [expandedDates, setExpandedDates] = useState<ReadonlySet<string>>(
    new Set(),
  );

  if (events.length === 0) {
    return null;
  }

  return (
    <section>
      <h2 className={styles.sectionHeading}>{heading}</h2>
      <ol className={styles.list}>
        {dateGroupsOf(events).flatMap(([date, dayEvents]) => {
          const expanded = expandedDates.has(date);
          const shown = expanded
            ? dayEvents
            : dayEvents.slice(0, EVENTS_PER_DAY_TIER_CAP);
          const remaining = dayEvents.length - shown.length;

          const items = shown.map((event) => (
            <li key={event.id}>
              <EventItem event={event} />
            </li>
          ));

          if (remaining > 0) {
            items.push(
              <li key={`${date}-more`}>
                <button
                  type="button"
                  className={styles.moreButton}
                  onClick={() =>
                    setExpandedDates((prev) => new Set(prev).add(date))
                  }
                >
                  {`+${remaining} more on ${formatDate(date)}`}
                </button>
              </li>,
            );
          }

          return items;
        })}
      </ol>
    </section>
  );
}

/**
 * `events`, split into the default view — confirmed and possible, never capped — and a reveal
 * control for everything else, grouped under "Loosely linked" and "Other" once pressed. Collapsed
 * on every render, per Ticket #458's Acceptance Criteria: the choice is never persisted, and a
 * fresh fetch always remounts this component rather than reusing its state.
 *
 * Where the default view is empty but `events` is not, a designed empty state takes its place,
 * keyed on `keptCount` rather than on whether anything matched, per Ticket #470: `keptCount` of
 * `0` (or not sent at all, for a payload from before this field existed) shows
 * `NO_WATCHLIST_MESSAGE` — the reader has Kept nothing, so there was never anything to match.
 * A `keptCount` above `0` shows `NO_MATCHING_EVENTS_MESSAGE` instead, naming how many companies
 * the reader Kept: they have done the thing the old message asked for, and the Diary just has
 * nothing to show them in this section yet. "Keep a few companies" must never show once
 * `keptCount` is positive. Checked independently for each caller, so the Past and Upcoming
 * sections each get their own notice.
 */
function TieredEvents({
  events,
  keptCount,
}: {
  events: DiaryEntry[];
  keptCount?: number;
}) {
  const [revealed, setRevealed] = useState(false);

  const defaultEvents = events.filter((event) => {
    const tier = tierOf(event);
    return tier === "confirmed" || tier === "possible";
  });
  const looseEvents = events.filter((event) => tierOf(event) === "loose");
  const otherEvents = events.filter((event) => tierOf(event) === "none");
  const hiddenCount = looseEvents.length + otherEvents.length;

  const showEmptyNotice = events.length > 0 && defaultEvents.length === 0;
  const emptyNotice =
    keptCount !== undefined && keptCount > 0 ? (
      <StateNotice
        title={NO_MATCHING_EVENTS_MESSAGE}
        body={noMatchingEventsDetail(keptCount)}
      />
    ) : (
      <StateNotice title={NO_WATCHLIST_MESSAGE} body={NO_WATCHLIST_DETAIL} />
    );

  return (
    <>
      {showEmptyNotice ? emptyNotice : <EventList events={defaultEvents} />}
      {hiddenCount === 0 ? null : (
        <div className={styles.reveal}>
          <button
            type="button"
            className={styles.revealButton}
            aria-expanded={revealed}
            onClick={() => setRevealed((shown) => !shown)}
          >
            {`${revealed ? "Hide" : "Show"} ${hiddenCount} loosely linked and other Events`}
          </button>
          {revealed ? (
            <>
              <TierGroup heading={LOOSE_EVENTS_HEADING} events={looseEvents} />
              <TierGroup heading={OTHER_EVENTS_HEADING} events={otherEvents} />
            </>
          ) : null}
        </div>
      )}
    </>
  );
}

/**
 * The calendar of startup Events, read through `GET /api/events` rather than Postgres
 * directly, per CLAUDE.md. Relevance arrives with each Event rather than being worked out here:
 * this component renders `important`, `relevance` and `matched_companies`, and never computes
 * any of them (Ticket #457's `classifyEventRelevance` is the one place that does).
 *
 * On load, only the confirmed and possible tiers show, soonest first: the default view shows
 * Events with a real link to the Watchlist (confirmed) or a hint in the Event's title, venue or
 * link (possible), so Jack's Thursday stops being a wall of ten or twenty Events. Everything
 * else — loosely linked and unrelated Events — sits one click behind a reveal control that names
 * how many there are, per `TieredEvents` above. A confirmed Event is marked three ways so it
 * reads as such to someone who cannot tell the accent from the rest of the page: the card lifted
 * on a shadow with a larger name, a star, and the words naming the Kept companies attending; the
 * possible and loose tiers get their own mark, label and border rather than relying on colour.
 *
 * With the toggle on, the Events arrive already split into a past group and an upcoming group,
 * each in its own order; this component groups them under a "Past" and an "Upcoming" heading
 * rather than resorting them, and does not recompute which group an Event is in — `past` says
 * that. Each group gets its own default view and its own reveal control, since a day's cap is
 * naturally scoped to the group whose dates it is capping. With the toggle off, the page renders
 * the one list it always has, with no Past/Upcoming headings.
 */
export function Diary() {
  const [includePast, setIncludePast] = useState(false);
  const [state, setState] = useState<DiaryState>({ status: "loading" });
  const pastFetchInFlightRef = useRef(false);
  const isMountedRef = useRef(true);

  // Track whether the component is mounted to prevent setState on unmounted component.
  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Initial fetch for upcoming events only.
  useEffect(() => {
    fetchDiary(false)
      .then((page) => {
        if (isMountedRef.current) {
          setState({
            status: "ready",
            events: page.events,
            keptCount: page.kept_count,
            pastEvents: null,
            pastLoading: false,
            pastError: false,
          });
        }
      })
      .catch((error: unknown) => {
        console.error(error);
        if (isMountedRef.current) {
          setState({ status: "error" });
        }
      });
  }, []);

  // Fetch past events when includePast becomes true for the first time.
  useLayoutEffect(() => {
    if (!includePast || state.status !== "ready") {
      return;
    }

    // Already have past events cached or fetch is in flight.
    if (state.pastEvents !== null || pastFetchInFlightRef.current) {
      return;
    }

    setState((prev) =>
      prev.status === "ready"
        ? { ...prev, pastLoading: true, pastError: false }
        : prev,
    );

    pastFetchInFlightRef.current = true;

    fetchDiary(true)
      .then((page) => {
        if (isMountedRef.current) {
          const past = page.events.filter((event) => event.past);
          setState((prev) =>
            prev.status === "ready"
              ? {
                  ...prev,
                  pastEvents: past,
                  pastLoading: false,
                  pastError: false,
                }
              : prev,
          );
        }
      })
      .catch((error: unknown) => {
        console.error(error);
        if (isMountedRef.current) {
          setState((prev) =>
            prev.status === "ready"
              ? { ...prev, pastLoading: false, pastError: true }
              : prev,
          );
        }
      })
      .finally(() => {
        if (isMountedRef.current) {
          pastFetchInFlightRef.current = false;
        }
      });
  }, [includePast, state]);

  const togglePast = () => {
    setIncludePast((shown) => {
      const newIncludePast = !shown;
      if (
        newIncludePast &&
        state.status === "ready" &&
        state.pastEvents === null
      ) {
        setState((prev) =>
          prev.status === "ready"
            ? { ...prev, pastLoading: true, pastError: false }
            : prev,
        );
      }
      return newIncludePast;
    });
  };

  const retryPastFetch = () => {
    if (state.status === "ready") {
      pastFetchInFlightRef.current = false;
      setState((prev) =>
        prev.status === "ready"
          ? { ...prev, pastLoading: true, pastError: false }
          : prev,
      );
    }
  };

  let body;

  if (state.status === "loading") {
    body = (
      <StateNotice
        busy
        title={LOADING_DIARY_MESSAGE}
        body={LOADING_DIARY_DETAIL}
      />
    );
  } else if (state.status === "error") {
    body = (
      <StateNotice
        tone="danger"
        live="alert"
        title={LOAD_ERROR_MESSAGE}
        body={LOAD_ERROR_DETAIL}
      />
    );
  } else if (
    state.events.length === 0 &&
    (state.pastEvents === null || state.pastEvents.length === 0) &&
    !state.pastLoading &&
    !state.pastError
  ) {
    body = includePast ? (
      <StateNotice
        title={EMPTY_DIARY_WITH_PAST_MESSAGE}
        body={EMPTY_DIARY_WITH_PAST_DETAIL}
      />
    ) : (
      <StateNotice title={EMPTY_DIARY_MESSAGE} body={EMPTY_DIARY_DETAIL} />
    );
  } else if (includePast) {
    const upcoming = state.events.filter((event) => !event.past);
    const past = state.pastEvents ?? [];

    body = (
      <>
        <section>
          <h2 className={styles.sectionHeading}>{PAST_EVENTS_HEADING}</h2>
          {state.pastLoading || state.pastError ? (
            <PastSectionNotice
              loading={state.pastLoading}
              error={state.pastError}
              onRetry={state.pastError ? retryPastFetch : undefined}
            />
          ) : (
            <TieredEvents events={past} keptCount={state.keptCount} />
          )}
        </section>
        <section>
          <h2 className={styles.sectionHeading}>{UPCOMING_EVENTS_HEADING}</h2>
          <TieredEvents events={upcoming} keptCount={state.keptCount} />
        </section>
      </>
    );
  } else {
    body = <TieredEvents events={state.events} keptCount={state.keptCount} />;
  }

  const count =
    state.status === "ready"
      ? includePast && state.pastEvents !== null
        ? state.events.length + state.pastEvents.length
        : state.events.length
      : null;

  return (
    <main className={styles.diary}>
      <div className={styles.header}>
        <h1 className={styles.title}>Diary</h1>
        {count === null ? null : (
          <p className={styles.count}>
            {count} {count === 1 ? "Event" : "Events"}
          </p>
        )}
        <button
          className={styles.toggle}
          type="button"
          aria-pressed={includePast}
          onClick={togglePast}
        >
          {includePast ? HIDE_PAST_LABEL : SHOW_PAST_LABEL}
        </button>
      </div>
      {body}
    </main>
  );
}
