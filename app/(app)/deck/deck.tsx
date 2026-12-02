"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { CompanyLinks, Founder } from "../../../db/profile-input";
import {
  ProfileCard,
  type HiringBadgeData,
} from "../../../lib/ui/profile-card";
import { StateNotice } from "../../../lib/ui/state-notice";
import styles from "./deck.module.css";

type Profile = {
  id: string;
  name: string;
  description: string;
  sector: string;
  stage: string;
  website: string | null;
  location: string | null;
  founders: Founder[] | null;
  links: CompanyLinks | null;
  /** Every Source that found the company, which the Company tab names. */
  sources?: string[];
  /** This company's open-role counts, for the "Hiring" badge. */
  hiring?: HiringBadgeData;
};

type ProfilesPage = {
  profiles: Profile[];
  next_cursor: string | null;
};

type ReadyState = {
  status: "ready";
  profiles: Profile[];
  index: number;
  nextCursor: string | null;
};

type DeckState =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "error"; message: string; detail: string }
  // The reader has decided every Profile dealt so far and the next page, fetched by
  // `nextCursor`, has not arrived yet. `PREFETCH_AT_REMAINING` exists so this is rare.
  | { status: "dealing"; nextCursor: string }
  | ReadyState;

type Decision = "keep" | "pass";

/** A Keep or Pass whose write came back failed, kept on screen until a retry lands. */
type UnsavedSwipe = {
  profile: Profile;
  decision: Decision;
  retrying: boolean;
};

/**
 * The card just decided, on its way off the table. `key` restarts the animation when a second
 * decision lands before the first card has gone; `fromX` is where a swipe let go of it.
 */
type LeavingCard = {
  key: number;
  profile: Profile;
  decision: Decision;
  fromX: number;
};

/**
 * Whether to animate a decided card away. Never under `prefers-reduced-motion`, and never
 * where `matchMedia` does not exist (jsdom), since without a browser to run the animation its
 * `animationend` would never come and the copy would never be removed.
 */
function motionAllowed(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * The decision the reader made most recently, which the Undo control takes back. Exactly one,
 * or none: a Pass is final and can happen by accident — a quarter of the card's width commits,
 * so a thumb drifting left removes a company from this reader's Deck for good — and the answer
 * to that is taking back the decision just made, not a list of every past one.
 */
type UndoTarget = { profile: Profile; decision: Decision };

/**
 * How many Profiles may be left in hand, counting the one on screen, before the next page is
 * fetched. Fetching a page is one round trip, measured at about 100 ms to production before
 * auth and the query are added, and a reader deciding as fast as they can read a name still
 * spends a few hundred milliseconds a Profile. Five Profiles is over a second of that pace:
 * several page fetches of headroom, so the next page is in hand before the reader reaches the
 * end of this one. In Profiles rather than time, because the reader's pace is what runs the
 * Deck down.
 */
export const PREFETCH_AT_REMAINING = 5;

/**
 * How far across the card a pointer drag has to travel before letting go decides the Profile:
 * a quarter of the card's own width, so the gesture means the same thing on a phone and on a
 * laptop, where a pixel count would not. Short of it the card springs back and nothing is
 * recorded. Distance alone decides — a flick is not a decision, by Ticket #231.
 */
export const SWIPE_COMMIT_FRACTION = 0.25;

/**
 * How far a pointer has to move before the press counts as a drag at all, in CSS pixels.
 * Under this it is still a press: a tap on the card, or a thumb about to scroll. The first
 * move past it fixes the gesture's axis for the rest of its life, so a drag that set off
 * downwards stays a scroll however far sideways it wanders afterwards.
 */
const SWIPE_SLOP_PX = 8;

/**
 * What inside the card answers a pointer itself: the tabs, and the links on the Contact tab.
 * A press that starts on one of these belongs to that control, and never starts a swipe.
 */
const INTERACTIVE_SELECTOR = "a, button, input, select, textarea, summary";

/** A pointer drag under way on the card. */
type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  /** The card's width when the drag began: what `SWIPE_COMMIT_FRACTION` is a fraction of. */
  width: number;
  /** Set by the first move past `SWIPE_SLOP_PX`, and only when that move was mostly sideways. */
  horizontal: boolean;
};

/** A real string rather than a blank screen, per the Ticket. */
export const EMPTY_DECK_MESSAGE = "No Profiles left in the Deck.";

/** Shown while the first `GET /api/profiles` is in flight. The Deck used to render nothing
 * at all here, which is indistinguishable from a page that failed to boot. */
export const LOADING_DECK_MESSAGE = "Dealing the Deck…";

/** Shown when the initial `GET /api/profiles` fails, so a dead network leaves Jack looking
 * at an explicit message rather than a Deck stuck on "loading" forever. */
export const LOAD_ERROR_MESSAGE = "Couldn't load the Deck.";

/** Shown when the reader reaches the end of what has been dealt and fetching the next page
 * fails, so the Deck does not sit on "loading" forever with no explanation. */
export const ADVANCE_ERROR_MESSAGE = "Couldn't load the next Profile.";

const DECISION_LABEL: Record<Decision, string> = { keep: "Keep", pass: "Pass" };

/** Names the company and the decision, so the reader knows exactly what did not save. */
export function unsavedMessage(name: string, decision: Decision): string {
  return `Couldn't save your ${DECISION_LABEL[decision]} on ${name}.`;
}

/**
 * The Undo control's accessible name, which names the company and the decision rather than
 * saying only "Undo": a reader on a screen reader, or looking at a list of the page's
 * controls, is told what it would take back before they press it.
 */
export function undoLabel(name: string, decision: Decision): string {
  return `Undo ${DECISION_LABEL[decision]} on ${name}`;
}

/** Names the company, so the reader knows which decision is still standing. */
export function undoErrorMessage(name: string, decision: Decision): string {
  return `Couldn't undo your ${DECISION_LABEL[decision]} on ${name}. It still stands.`;
}

// The second line of each designed state: what it means, or what to do next. Not exported,
// because the line a test pins a state on is the title above it.
const LOADING_DECK_DETAIL = "Fetching the Profiles you have not judged yet.";
const EMPTY_DECK_DETAIL =
  "Everything in the Deck has been Kept or Passed. More arrive the next time a Source runs.";
const LOAD_ERROR_DETAIL = "Check your connection, then reload the page.";
const ADVANCE_ERROR_DETAIL =
  "Check your connection, then reload the page to carry on from the next Profile.";

/**
 * The same two states when the server answered 429 rather than not answering at all. A rate
 * limit is a wait, not a broken connection, and "check your connection" is the wrong
 * instruction for it: the reader's network is fine and reloading immediately will be refused
 * again. The API's limit is 60 requests a minute per User (see `lib/api/rate-limit.ts` and
 * docs/adr/0006), so a minute is the honest thing to tell them to wait.
 *
 * Exported, unlike the four details above, because here the second line is the whole state: the
 * title it sits under is the same one a dead network shows, and what a test has to be able to
 * pin is that a rate limit does not tell the reader to check a connection that is fine.
 */
export const RATE_LIMITED_DETAIL =
  "The Deck has been asked for Profiles too many times. Wait a minute, then reload the page.";
export const RATE_LIMITED_ADVANCE_DETAIL =
  "The Deck has been asked for Profiles too many times. Wait a minute, then reload the page to carry on from the next Profile.";

/**
 * How long the Deck waits for one `GET /api/profiles` before treating the request as failed,
 * the way `ROLES_FETCH_TIMEOUT_MS` does for the Roles tab. Longer than that five seconds,
 * because this is not a single-Profile read: the first page ranks the whole Catalogue, reads
 * nine correlated subqueries a card and counts the page's open roles. Far shorter than the
 * ~50 seconds a Bay Area reader spent on `LOADING_DECK_MESSAGE` on 2 Dec 2026 with nothing
 * but a loading message to go on, which is the point — a page this slow is a fault, and the
 * reader is owed the error state rather than an animation. Looser than
 * `FIRST_PAGE_BUDGET_MS` in `db/deck-scale.test.ts` on purpose: that bounds the query, this
 * also covers a slow phone on a slow network, and a UI timeout tight enough to flake would
 * be worse than none. See #433.
 */
export const DECK_FETCH_TIMEOUT_MS = 10_000;

/**
 * The longest `Retry-After` the Deck will sit through before giving up and saying so. The
 * limiter's window is a minute, so it can legitimately ask for a wait far longer than anyone
 * will watch a loading message for; past this the reader is told to wait and retry instead,
 * because a Deck that silently waits 45 seconds is the hang this Ticket is about.
 */
const MAX_RETRY_AFTER_MS = 5_000;

/** A 429 the Deck did not get past: the reader has to wait, not reconnect. */
class RateLimitedError extends Error {
  constructor(url: string) {
    super(`GET ${url} was rate-limited`);
    this.name = "RateLimitedError";
  }
}

/**
 * How long the response says to wait, in milliseconds, or null if it does not say or asks for
 * longer than the Deck will wait. `tooManyRequests` sets `Retry-After` as whole seconds, which
 * is one of the two forms RFC 9110 allows; an HTTP date is the other, and is deliberately not
 * parsed here — this repo never sends one, and guessing at a date's clock skew to decide how
 * long to hold a loading message is worse than showing the error.
 */
function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("Retry-After");

  if (header === null || !/^\d+$/.test(header.trim())) {
    return null;
  }

  const ms = Number(header.trim()) * 1_000;

  return ms > MAX_RETRY_AFTER_MS ? null : ms;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One `GET`, abandoned at `DECK_FETCH_TIMEOUT_MS`. Its own `AbortController` per attempt, so
 * a 429 retried after `Retry-After` gets the whole budget again rather than whatever the first
 * attempt left of it, and so a `fetch` that never settles rejects instead of leaving the Deck
 * on `LOADING_DECK_MESSAGE` forever.
 */
async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, DECK_FETCH_TIMEOUT_MS);

  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * One page of the Deck. A 429 is retried once, after the delay the response itself asks for:
 * the limit is per User per server instance and a Deck prefetching pages can reach it without
 * anybody doing anything wrong, so one quiet retry is worth more than an error state the
 * reader has to act on. Anything the retry does not fix — a second 429, or a wait longer than
 * `MAX_RETRY_AFTER_MS` — throws `RateLimitedError`, which the caller turns into the
 * wait-and-retry copy rather than "check your connection".
 */
async function fetchPage(cursor: string | null): Promise<ProfilesPage> {
  const url =
    cursor === null
      ? "/api/profiles"
      : `/api/profiles?cursor=${encodeURIComponent(cursor)}`;

  let response = await fetchWithTimeout(url);

  if (response.status === 429) {
    const delay = retryAfterMs(response);

    if (delay === null) {
      throw new RateLimitedError(url);
    }

    await wait(delay);
    response = await fetchWithTimeout(url);

    if (response.status === 429) {
      throw new RateLimitedError(url);
    }
  }

  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}`);
  }

  return (await response.json()) as ProfilesPage;
}

/** Throws on a non-2xx response, so a swipe that failed server-side is never mistaken for
 * one that was recorded. `keepalive` lets a write already in flight finish if the reader
 * closes the tab straight after deciding, which they can now that nothing waits on it. */
async function recordSwipe(id: string, decision: Decision): Promise<void> {
  const url = `/api/profiles/${id}/${decision}`;
  const response = await fetch(url, { method: "POST", keepalive: true });

  if (!response.ok) {
    throw new Error(`POST ${url} failed with ${response.status}`);
  }
}

/**
 * Deletes this reader's decision about one Company Profile. Throws on anything but a 2xx, a
 * 404 included: no decision to take back is as much a reason to leave the card where it is as
 * a 500 is, since either way the Deck cannot say the reader's decision is gone.
 */
async function undoSwipe(id: string): Promise<void> {
  const url = `/api/profiles/${id}/swipe`;
  const response = await fetch(url, { method: "DELETE" });

  if (!response.ok) {
    throw new Error(`DELETE ${url} failed with ${response.status}`);
  }
}

/**
 * Deals `page` in behind `remaining`, the Profiles still in hand, leaving out any Profile
 * already decided this session or already in hand. The server stops dealing a Profile once
 * its swipe lands, but a swipe can still be in flight, or have failed, when a page is fetched.
 */
function stateAfter(
  remaining: Profile[],
  page: ProfilesPage,
  decided: ReadonlySet<string>,
): DeckState {
  const inHand = new Set(remaining.map((profile) => profile.id));
  const profiles = [
    ...remaining,
    ...page.profiles.filter(
      (profile) => !decided.has(profile.id) && !inHand.has(profile.id),
    ),
  ];

  if (profiles.length > 0) {
    return {
      status: "ready",
      profiles,
      index: 0,
      nextCursor: page.next_cursor,
    };
  }

  return page.next_cursor === null
    ? { status: "empty" }
    : { status: "dealing", nextCursor: page.next_cursor };
}

/**
 * Advances past the Profile at `current.index`, synchronously: the next Profile in hand, or
 * the empty state when the Deck has nothing more, or "dealing" when the next page is still
 * on its way.
 */
function stateAfterAdvancing(current: ReadyState): DeckState {
  const nextIndex = current.index + 1;

  if (nextIndex < current.profiles.length) {
    return { ...current, index: nextIndex };
  }

  return current.nextCursor === null
    ? { status: "empty" }
    : { status: "dealing", nextCursor: current.nextCursor };
}

/**
 * Puts `profile` back on top, the decision about it having been taken back.
 *
 * The ordinary case is the first branch: `decide` only moved the index on, so the card is
 * still in hand one behind the one on screen and stepping back is the whole of the undo. No
 * page is fetched either way — the Deck deals what it is already holding.
 *
 * Any other state has lost the card from its hand: a page dealt in since drops the Profiles
 * already decided (see `stateAfter`), and a decision that emptied the Deck left "empty" or
 * "dealing" behind it with no hand at all. There the Profile the Undo control was holding goes
 * back on its own, in front of whatever is left, and the Deck keeps what it already knew about
 * the next page so the rest of the Deck still follows. An error state knows no cursor to keep,
 * so there the card comes back and the Deck ends behind it — the reader has already been told
 * to reload, and one card they asked for beats the error they were looking at.
 */
function stateAfterUndoing(current: DeckState, profile: Profile): DeckState {
  if (
    current.status === "ready" &&
    current.profiles[current.index - 1]?.id === profile.id
  ) {
    return { ...current, index: current.index - 1 };
  }

  return {
    status: "ready",
    profiles:
      current.status === "ready"
        ? [profile, ...current.profiles.slice(current.index)]
        : [profile],
    index: 0,
    nextCursor:
      current.status === "ready" || current.status === "dealing"
        ? current.nextCursor
        : null,
  };
}

/** The cursor of the page the Deck needs fetched now, or null if it has enough in hand. */
function cursorToFetch(state: DeckState): string | null {
  if (state.status === "dealing") {
    return state.nextCursor;
  }

  if (
    state.status === "ready" &&
    state.profiles.length - state.index <= PREFETCH_AT_REMAINING
  ) {
    return state.nextCursor;
  }

  return null;
}

/**
 * The core product surface: the current Profile from the Deck, with Keep and Pass. Kept as a
 * Client Component so it can hold the Deck's position and answer arrow keys; `page.tsx` is the
 * server-rendered shell around it. Every read and write still goes through `/api/profiles`
 * rather than Postgres directly, per CLAUDE.md.
 *
 * A decision advances the Deck first and is recorded after: nothing on the network sits
 * between a Keep or Pass and the next Profile. A write that fails is rarer than one that
 * succeeds, so rather than make every swipe wait to be sure, a failure is surfaced by name,
 * with a retry, however far the reader has moved on.
 */
export function Deck() {
  const [state, setState] = useState<DeckState>({ status: "loading" });
  const stateRef = useRef(state);
  const [unsaved, setUnsaved] = useState<UnsavedSwipe[]>([]);

  // The card just decided, drawn once more on its way off the table. Decoration only: the Deck
  // has already advanced by the time this renders, and it is removed when its animation ends.
  const [leaving, setLeaving] = useState<LeavingCard | null>(null);
  const leavingKeyRef = useRef(0);

  // The decision the Undo control is offering to take back, the one in flight, and the error
  // from one that did not. Only ever the most recent decision: `decide` replaces it.
  const [undoable, setUndoable] = useState<UndoTarget | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);
  const undoingRef = useRef(false);

  // Every state change goes through here, and the ref is written first. An effect would have
  // been a render behind: React flushes a passive effect in a task *after* the commit that
  // painted the new Profile, so a Keep clicked in that window read a stale `stateRef` — still
  // "loading" — and `decide` dropped the click on the floor with nothing to show for it. The
  // click was silently lost in the browser and made `deck.test.tsx` flaky under load. It
  // matters more now that decisions come as fast as the reader can make them.
  const commit = useCallback((next: DeckState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  // Every Profile decided this session, added synchronously in `decide`. This is what makes a
  // decision exactly once per Profile: `decide` refuses a Profile already in it, and no page
  // is dealt with one of them in, whatever order the writes behind them complete in.
  const decidedRef = useRef(new Set<string>());

  // The Profiles with a write in flight, so a retry clicked twice, or clicked while the first
  // write is still out, cannot record the same Profile twice.
  const savingRef = useRef(new Set<string>());

  // The write in flight for each of them, settled either way, so an Undo can wait for the
  // decision it is taking back to have been recorded before it deletes it. A reader can press
  // Undo inside the round trip that records the swipe, and a DELETE that overtook the POST
  // would answer 404 and leave the decision standing behind it.
  const writesRef = useRef(new Map<string, Promise<void>>());

  // The cursor of the page being fetched, so a re-render does not fetch it a second time.
  const fetchingRef = useRef<string | null>(null);

  useEffect(() => {
    fetchPage(null)
      .then((page) => commit(stateAfter([], page, decidedRef.current)))
      .catch((error: unknown) => {
        console.error(error);
        commit({
          status: "error",
          message: LOAD_ERROR_MESSAGE,
          detail:
            error instanceof RateLimitedError
              ? RATE_LIMITED_DETAIL
              : LOAD_ERROR_DETAIL,
        });
      });
  }, [commit]);

  // Fetches the next page ahead of need, and runs after the render that showed the next
  // Profile, never between a decision and it. A prefetch that fails is only worth telling the
  // reader about once they are actually waiting on it; before then the next decision retries.
  useEffect(() => {
    const cursor = cursorToFetch(state);

    if (cursor === null || fetchingRef.current === cursor) {
      return;
    }

    fetchingRef.current = cursor;

    fetchPage(cursor)
      .then((page) => {
        const current = stateRef.current;

        // Only the state that asked for this page can take it: its cursor is the proof.
        if (current.status === "ready" && current.nextCursor === cursor) {
          commit(
            stateAfter(
              current.profiles.slice(current.index),
              page,
              decidedRef.current,
            ),
          );
        } else if (
          current.status === "dealing" &&
          current.nextCursor === cursor
        ) {
          commit(stateAfter([], page, decidedRef.current));
        }
      })
      .catch((error: unknown) => {
        console.error(error);
        fetchingRef.current = null;

        const current = stateRef.current;

        if (current.status === "dealing" && current.nextCursor === cursor) {
          commit({
            status: "error",
            message: ADVANCE_ERROR_MESSAGE,
            detail:
              error instanceof RateLimitedError
                ? RATE_LIMITED_ADVANCE_DETAIL
                : ADVANCE_ERROR_DETAIL,
          });
        }
      });
  }, [state, commit]);

  const save = useCallback((profile: Profile, decision: Decision) => {
    if (savingRef.current.has(profile.id)) {
      return;
    }

    savingRef.current.add(profile.id);

    const settle = (failed: boolean) => {
      savingRef.current.delete(profile.id);
      setUnsaved((list) => {
        const others = list.filter((swipe) => swipe.profile.id !== profile.id);

        if (failed) {
          return [...others, { profile, decision, retrying: false }];
        }

        // The common case, a first write that landed: keep the same list so nothing renders.
        return others.length === list.length ? list : others;
      });
    };

    const write = recordSwipe(profile.id, decision).then(
      () => settle(false),
      (error: unknown) => {
        console.error(error);
        settle(true);
      },
    );

    writesRef.current.set(profile.id, write);

    // Forgotten once it has settled, but only if no later write for the same Profile has
    // replaced it — a Profile Undone and decided again is written twice.
    void write.then(() => {
      if (writesRef.current.get(profile.id) === write) {
        writesRef.current.delete(profile.id);
      }
    });
  }, []);

  const retry = useCallback(
    (swipe: UnsavedSwipe) => {
      setUnsaved((list) =>
        list.map((other) =>
          other.profile.id === swipe.profile.id
            ? { ...other, retrying: true }
            : other,
        ),
      );
      save(swipe.profile, swipe.decision);
    },
    [save],
  );

  // Read from the ref rather than closing over `state`, so this stays one stable function
  // across renders and the keydown listener below does not need to be torn down and rebuilt
  // on every Keep or Pass.
  const decide = useCallback(
    // `fromX` is where a swipe let go of the card, so it leaves from there rather than
    // jumping back to the middle first. Buttons and arrow keys decide from rest.
    (decision: Decision, fromX = 0) => {
      const current = stateRef.current;

      if (current.status !== "ready") {
        return;
      }

      // `current.index` only ever comes from `stateAfter` or `stateAfterAdvancing`, both of
      // which keep it within `current.profiles`, so a "ready" state always has a Profile here.
      const profile = current.profiles[current.index]!;

      if (decidedRef.current.has(profile.id)) {
        return;
      }

      decidedRef.current.add(profile.id);

      // This decision is now the one Undo takes back, in place of whatever the last one was:
      // one decision can be taken back, and it is always the most recent. An error from an
      // Undo of the decision before it is no longer about anything the control offers.
      setUndoable({ profile, decision });
      setUndoError(null);

      // Advance first, then record. A second decision fired before React re-renders (a fast
      // double click) reads the advanced `stateRef` and decides the next Profile, which is
      // what the reader asked for, rather than being swallowed.
      commit(stateAfterAdvancing(current));
      save(profile, decision);

      if (motionAllowed()) {
        leavingKeyRef.current += 1;
        setLeaving({ key: leavingKeyRef.current, profile, decision, fromX });
      }
    },
    [commit, save],
  );

  /**
   * Takes back the decision the reader just made and puts its card back on top. The write is
   * waited on first, for the reason `writesRef` gives, and the Deck only moves once the delete
   * has actually landed: an Undo the server refused has to leave the decision standing, since
   * dealing the card again would be showing the reader a company their Deck no longer holds.
   */
  const undo = useCallback(
    (target: UndoTarget) => {
      // A ref rather than `undoing` itself, for the same reason `savingRef` is one: the button
      // is disabled while a delete is out, but a second press in the same tick as the first —
      // Enter held down on it — reaches this before React has re-rendered it disabled.
      if (undoingRef.current) {
        return;
      }

      undoingRef.current = true;
      setUndoing(true);
      setUndoError(null);

      const settle = () => {
        undoingRef.current = false;
        setUndoing(false);
      };

      const pending =
        writesRef.current.get(target.profile.id) ?? Promise.resolve();

      void pending
        .then(() => undoSwipe(target.profile.id))
        .then(
          () => {
            // Undecided again, so the Deck may deal this Profile and `decide` may take it.
            decidedRef.current.delete(target.profile.id);
            settle();
            setUndoable(null);
            // A decision that has been taken back is not one to go on offering to save: the
            // row is gone, and retrying the write would record the Pass the reader just undid.
            setUnsaved((list) => {
              const others = list.filter(
                (swipe) => swipe.profile.id !== target.profile.id,
              );

              return others.length === list.length ? list : others;
            });
            // An Undo quick enough to land mid-throw would otherwise show the card twice: back
            // on top at rest, and its copy still flying off over it.
            setLeaving((current) =>
              current?.profile.id === target.profile.id ? null : current,
            );
            commit(stateAfterUndoing(stateRef.current, target.profile));
          },
          (error: unknown) => {
            console.error(error);
            settle();
            setUndoError(
              undoErrorMessage(target.profile.name, target.decision),
            );
          },
        );
    },
    [commit],
  );

  // The drag under way, if any, and how far the card has been pulled from its resting place.
  // The gesture lives in a ref because the listeners below are registered once, when the
  // pointer goes down, and read the start of the drag from it on every move; the offset is in
  // state because it is the only part of a gesture the render needs.
  const gestureRef = useRef<Gesture | null>(null);
  const detachRef = useRef<(() => void) | null>(null);
  const [dragX, setDragX] = useState<number | null>(null);

  const endGesture = useCallback(() => {
    gestureRef.current = null;
    detachRef.current?.();
    detachRef.current = null;
    setDragX(null);
  }, []);

  // A drag still live when the Deck unmounts would otherwise leave its listeners on `window`.
  useEffect(() => () => detachRef.current?.(), []);

  /**
   * A press on the card. The rest of the drag is followed on `window` rather than on the card
   * itself, so a pointer that leaves the card mid-drag — off the top of a phone, past the
   * edge of a laptop window — is still the same gesture, and letting go anywhere ends it.
   * Every commit goes through `decide`, exactly as the buttons and the arrow keys do.
   */
  const startGesture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        !event.isPrimary ||
        event.button !== 0 ||
        gestureRef.current !== null
      ) {
        return;
      }

      if (
        event.target instanceof Element &&
        event.target.closest(INTERACTIVE_SELECTOR) !== null
      ) {
        return;
      }

      const gesture: Gesture = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        width: event.currentTarget.getBoundingClientRect().width,
        horizontal: false,
      };

      gestureRef.current = gesture;

      function onMove(move: PointerEvent) {
        if (move.pointerId !== gesture.pointerId) {
          return;
        }

        const dx = move.clientX - gesture.startX;
        const dy = move.clientY - gesture.startY;

        if (!gesture.horizontal) {
          if (Math.abs(dx) < SWIPE_SLOP_PX && Math.abs(dy) < SWIPE_SLOP_PX) {
            return;
          }

          // Mostly vertical: the reader is scrolling the page, which the browser is doing for
          // them under `touch-action: pan-y`. Dropping the gesture here is what stops the rest
          // of that scroll from ever being read as a Keep or a Pass.
          if (Math.abs(dx) <= Math.abs(dy)) {
            endGesture();
            return;
          }

          gesture.horizontal = true;
        }

        setDragX(dx);
      }

      function onUp(up: PointerEvent) {
        if (up.pointerId !== gesture.pointerId) {
          return;
        }

        const dx = up.clientX - gesture.startX;
        const committed =
          gesture.horizontal &&
          Math.abs(dx) >= gesture.width * SWIPE_COMMIT_FRACTION;

        endGesture();

        if (committed) {
          decide(dx > 0 ? "keep" : "pass", dx);
        }
      }

      function onCancel(cancel: PointerEvent) {
        if (cancel.pointerId === gesture.pointerId) {
          endGesture();
        }
      }

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);

      detachRef.current = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      };
    },
    [decide, endGesture],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // A key something inside the page has already claimed, such as an arrow key moving
      // between the card's tabs, is not a Keep or a Pass.
      if (event.defaultPrevented) {
        return;
      }

      // A held arrow key fires auto-repeat events, one per browser auto-repeat cycle. Each is
      // a decision in the keydown handler as written, and nothing here stops the second and
      // later ones. This check confines a held key to one decision: a final key press down.
      if (event.repeat) {
        return;
      }

      if (event.key === "ArrowLeft") {
        decide("pass");
      } else if (event.key === "ArrowRight") {
        decide("keep");
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [decide]);

  // Shown whatever state the Deck is in, since the reader has usually moved on by the time a
  // write comes back failed, possibly to the end of the Deck.
  const unsavedNotice =
    unsaved.length === 0 ? null : (
      <div role="alert" className={styles.unsaved}>
        <ul className={styles.unsavedList}>
          {unsaved.map((swipe) => (
            <li key={swipe.profile.id} className={styles.unsavedItem}>
              <span>{unsavedMessage(swipe.profile.name, swipe.decision)}</span>
              <button
                type="button"
                className={styles.retry}
                disabled={swipe.retrying}
                aria-label={`Retry ${DECISION_LABEL[swipe.decision]} on ${swipe.profile.name}`}
                onClick={() => retry(swipe)}
              >
                {swipe.retrying ? "Retrying…" : "Retry"}
              </button>
            </li>
          ))}
        </ul>
      </div>
    );

  /**
   * The way back from the decision just made, shown under the actions in every state the Deck
   * can be in after one: a Pass that emptied the Deck, or that landed while the next page was
   * still on its way, is exactly the kind a reader wants back. A real button, so it is in the
   * tab order and answers Enter and Space without any of that being written here.
   */
  const undoControl =
    undoable === null ? null : (
      <div className={styles.undo}>
        <button
          type="button"
          className={styles.undoAction}
          disabled={undoing}
          aria-label={undoLabel(undoable.profile.name, undoable.decision)}
          onClick={() => undo(undoable)}
        >
          {undoing ? "Undoing…" : "Undo"}
        </button>
        {undoError === null ? null : (
          <p role="alert" className={styles.undoError}>
            {undoError}
          </p>
        )}
      </div>
    );

  if (state.status === "loading" || state.status === "dealing") {
    return (
      <main className={styles.deck}>
        {unsavedNotice}
        <StateNotice
          busy
          title={LOADING_DECK_MESSAGE}
          body={LOADING_DECK_DETAIL}
        />
        {undoControl}
      </main>
    );
  }

  if (state.status === "error") {
    return (
      <main className={styles.deck}>
        {unsavedNotice}
        <StateNotice
          tone="danger"
          live="alert"
          title={state.message}
          body={state.detail}
        />
        {undoControl}
      </main>
    );
  }

  if (state.status === "empty") {
    return (
      <main className={styles.deck}>
        {unsavedNotice}
        <StateNotice title={EMPTY_DECK_MESSAGE} body={EMPTY_DECK_DETAIL} />
        {undoControl}
      </main>
    );
  }

  // Same invariant as in `decide`: a "ready" state always has a valid index.
  const profile = state.profiles[state.index]!;

  return (
    <main className={styles.deck}>
      {unsavedNotice}

      {/*
       * The card is the swipe surface as well as the card: a horizontal drag across it is the
       * same decision the two buttons below make. Keyed by Profile, which does two things:
       * every Profile opens on the Company tab rather than on whichever tab the last one was
       * left on, and a committed swipe replaces this element, so the Profile behind it starts
       * at rest rather than sliding in from wherever the last one was let go of.
       */}
      <div className={styles.stack}>
        {/* The wrapper draws the fanned stack, so it stays put while the card is dragged. */}
        <div
          key={profile.id}
          className={`${styles.swipe} ${dragX === null ? styles.resting : styles.dragging}`}
          style={
            dragX === null
              ? undefined
              : { transform: `translateX(${String(dragX)}px)` }
          }
          onPointerDown={startGesture}
        >
          <ProfileCard
            id={profile.id}
            headingLevel={1}
            name={profile.name}
            description={profile.description}
            sector={profile.sector}
            stage={profile.stage}
            location={profile.location}
            website={profile.website}
            founders={profile.founders}
            links={profile.links}
            sources={profile.sources}
            hiring={profile.hiring}
          />
        </div>

        {/*
         * The card just decided, flying off towards its decision while the next one is dealt
         * underneath. A copy for the eye alone: hidden from assistive tech and inert, so the
         * only card anything can read, focus or click is the one dealt.
         */}
        {leaving !== null && (
          <div
            key={leaving.key}
            className={`${styles.leaving} ${leaving.decision === "keep" ? styles.leavingKeep : styles.leavingPass}`}
            style={{ translate: `${String(leaving.fromX)}px 0` }}
            aria-hidden="true"
            inert
            onAnimationEnd={() =>
              setLeaving((current) =>
                current?.key === leaving.key ? null : current,
              )
            }
          >
            <ProfileCard
              id={leaving.profile.id}
              headingLevel={1}
              name={leaving.profile.name}
              description={leaving.profile.description}
              sector={leaving.profile.sector}
              stage={leaving.profile.stage}
              location={leaving.profile.location}
              website={leaving.profile.website}
              founders={leaving.profile.founders}
              links={leaving.profile.links}
              sources={leaving.profile.sources}
              hiring={leaving.profile.hiring}
            />
          </div>
        )}
      </div>

      {/*
       * Keep and Pass are the page's primary actions and are told apart without being read:
       * Pass is an outlined button carrying a cross, Keep a filled accent button carrying a
       * tick and taking half again the width. Colour is the last of those three signals, not
       * the only one — Ticket #12 asserts exactly that.
       */}
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.action} ${styles.pass}`}
          onClick={() => decide("pass")}
        >
          <CrossIcon />
          Pass
          <kbd className={styles.hint} aria-hidden="true">
            ←
          </kbd>
        </button>
        <button
          type="button"
          className={`${styles.action} ${styles.keep}`}
          onClick={() => decide("keep")}
        >
          <TickIcon />
          Keep
          <kbd className={styles.hint} aria-hidden="true">
            →
          </kbd>
        </button>
      </div>

      {undoControl}
    </main>
  );
}

/*
 * Two paths of inline SVG rather than an icon dependency: `/deck` has a gzipped bundle budget
 * (`e2e/deck-performance.spec.ts`) and these cost a few dozen bytes between them. Both are
 * hidden from assistive tech, so each button's accessible name stays exactly "Pass" or "Keep".
 */

function CrossIcon() {
  return (
    <svg
      className={styles.icon}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4.5 4.5l7 7m0-7l-7 7"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TickIcon() {
  return (
    <svg
      className={styles.icon}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3.5 8.5l3 3 6-6.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
