"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { SECTOR_LABELS } from "../../../db/sector-labels";
import { STAGE_LABELS } from "../../../db/stage-labels";
import { ProfileCard } from "../../../lib/ui/profile-card";
import { StateNotice } from "../../../lib/ui/state-notice";
import styles from "./search.module.css";

/**
 * The slugs in display order, read off the label maps' own key order rather than imported from
 * `db/profile-input.ts`: that file pulls in Zod, which `db/sector-labels.ts` and
 * `db/stage-labels.ts` exist apart from `SECTOR_VALUES`/`STAGE_VALUES` precisely to keep out of
 * a client bundle, the same reason `lib/ui/profile-card.tsx` reads them the same way.
 */
const SECTOR_SLUGS = Object.keys(SECTOR_LABELS);
const STAGE_SLUGS = Object.keys(STAGE_LABELS);

const SECTOR_PARAM = "sector";
const STAGE_PARAM = "stage";

type Decision = "keep" | "pass";

const DECISION_LABEL: Record<Decision, string> = {
  keep: "Kept",
  pass: "Passed",
};

/** One row on the wire, exactly as `GET /api/search` sends it. */
type SearchResult = {
  id: string;
  name: string;
  sector: string;
  stage: string;
  location: string | null;
  decision: Decision | null;
};

type SearchPageWire = {
  profiles: SearchResult[];
  next_cursor: string | null;
};

type ReadyState = {
  status: "ready";
  profiles: SearchResult[];
  nextCursor: string | null;
  loadingMore: boolean;
  loadMoreError: string | null;
};

type SearchState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; message: string; detail: string }
  | { status: "empty" }
  | ReadyState;

/** Shown until a Sector or a Stage is picked, so the Search tab never loads the Catalogue with
 * nothing to narrow it by. */
export const EMPTY_FILTERS_MESSAGE =
  "Pick a Sector or a Stage to search the Catalogue.";
const EMPTY_FILTERS_DETAIL =
  "Search does not load the whole Catalogue at once.";

export const EMPTY_RESULTS_MESSAGE = "No Company Profiles match these filters.";
const EMPTY_RESULTS_DETAIL = "Try a different Sector or Stage.";

export const LOADING_SEARCH_MESSAGE = "Searching…";
const LOADING_SEARCH_DETAIL =
  "Reading matching Company Profiles from the Catalogue.";

export const LOAD_ERROR_MESSAGE = "Couldn't search the Catalogue.";
const LOAD_ERROR_DETAIL = "Check your connection, then try again.";

/** The same reasoning as `RATE_LIMITED_DETAIL` in `app/(app)/deck/deck.tsx`: a 429 is a wait,
 * not a dead connection, so it gets its own copy rather than "check your connection". */
export const RATE_LIMITED_DETAIL =
  "Search has been asked for Profiles too many times. Wait a minute, then try again.";

export const LOAD_MORE_ERROR_MESSAGE = "Couldn't load more results.";

/**
 * How long one `GET /api/search` is given before it is treated as failed. Search runs a direct
 * filter on `profiles.sector`/`profiles.stage` with no correlated subquery (see `db/search.ts`
 * and `db/search-scale.test.ts`), so it is held to the Roles tab's own five-second budget
 * (`ROLES_FETCH_TIMEOUT_MS` in `lib/ui/profile-card.tsx`) rather than the Deck's ten: there is no
 * nine-subquery fill behind this query for a slow one to hide in.
 */
export const SEARCH_FETCH_TIMEOUT_MS = 5_000;

/** The longest `Retry-After` Search will sit through before giving up and saying so, matching
 * `MAX_RETRY_AFTER_MS` in `app/(app)/deck/deck.tsx` for the same reason: a wait a reader would
 * never sit through silently is the hang this exists to avoid. */
const MAX_RETRY_AFTER_MS = 5_000;

/** A 429 Search did not get past: the reader has to wait, not reconnect. */
class RateLimitedError extends Error {
  constructor(url: string) {
    super(`GET ${url} was rate-limited`);
    this.name = "RateLimitedError";
  }
}

/** How long the response says to wait, in milliseconds, or null if it does not say or asks for
 * longer than Search will wait. See `retryAfterMs` in `app/(app)/deck/deck.tsx`, which this
 * mirrors exactly. */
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

/** One `GET`, abandoned at `SEARCH_FETCH_TIMEOUT_MS` via its own `AbortController` — documented
 * here, next to the fetch it guards, per the Ticket. */
async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, SEARCH_FETCH_TIMEOUT_MS);

  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
}

/** One page of Search results. A 429 is retried once, after the delay the response itself asks
 * for, the same contract `fetchPage` in `app/(app)/deck/deck.tsx` keeps. */
async function fetchSearchPage(url: string): Promise<SearchPageWire> {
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

  return (await response.json()) as SearchPageWire;
}

function buildSearchUrl(
  sectors: readonly string[],
  stages: readonly string[],
  cursor: string | null,
): string {
  const params = new URLSearchParams();

  for (const sector of sectors) {
    params.append(SECTOR_PARAM, sector);
  }

  for (const stage of stages) {
    params.append(STAGE_PARAM, stage);
  }

  if (cursor !== null) {
    params.set("cursor", cursor);
  }

  return `/api/search?${params.toString()}`;
}

/** The slugs out of `known` that `values` actually names, dropping anything else — a URL typed
 * or bookmarked by hand, rather than one this page ever wrote. The schema at `GET /api/search`
 * is what rejects an unknown slug with a 422; this just keeps the checkbox state in sync with
 * what the Catalogue can actually be filtered by. */
function knownSlugsOf(values: string[], known: readonly string[]): string[] {
  return values.filter((value) => known.includes(value));
}

/**
 * The Search tab: a Sector and a Stage multi-select filtering the Catalogue directly, with no
 * ranking and no AI. Both filters are read from the URL on mount and written back to it on every
 * change, the same pattern `app/(app)/watchlist/watchlist.tsx` uses for its own two toggles, so a
 * reload or a shared link keeps exactly what was picked.
 */
export function Search() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const [sectors, setSectors] = useState<string[]>(() =>
    knownSlugsOf(searchParams.getAll(SECTOR_PARAM), SECTOR_SLUGS),
  );
  const [stages, setStages] = useState<string[]>(() =>
    knownSlugsOf(searchParams.getAll(STAGE_PARAM), STAGE_SLUGS),
  );
  const [state, setState] = useState<SearchState>(
    sectors.length === 0 && stages.length === 0
      ? { status: "idle" }
      : { status: "loading" },
  );
  // Which fetch is the current one, so a response for a filter change the reader has since
  // moved past is never the one that lands.
  const requestRef = useRef(0);

  function writeFilters(nextSectors: string[], nextStages: string[]) {
    const params = new URLSearchParams();

    for (const sector of nextSectors) {
      params.append(SECTOR_PARAM, sector);
    }

    for (const stage of nextStages) {
      params.append(STAGE_PARAM, stage);
    }

    const query = params.toString();
    router.replace(query.length === 0 ? pathname : `${pathname}?${query}`, {
      scroll: false,
    });
  }

  function toggleSector(sector: string, on: boolean) {
    const next = on
      ? [...sectors, sector]
      : sectors.filter((value) => value !== sector);

    setSectors(next);
    writeFilters(next, stages);
  }

  function toggleStage(stage: string, on: boolean) {
    const next = on
      ? [...stages, stage]
      : stages.filter((value) => value !== stage);

    setStages(next);
    writeFilters(sectors, next);
  }

  useEffect(() => {
    const requestId = ++requestRef.current;

    // "If both are empty, do not load the Catalogue", per the Ticket: no fetch at all, rather
    // than one `GET /api/search` happens to answer with nothing.
    if (sectors.length === 0 && stages.length === 0) {
      setState({ status: "idle" });
      return;
    }

    setState({ status: "loading" });

    fetchSearchPage(buildSearchUrl(sectors, stages, null))
      .then((page) => {
        if (requestRef.current !== requestId) {
          return;
        }

        setState(
          page.profiles.length === 0
            ? { status: "empty" }
            : {
                status: "ready",
                profiles: page.profiles,
                nextCursor: page.next_cursor,
                loadingMore: false,
                loadMoreError: null,
              },
        );
      })
      .catch((error: unknown) => {
        if (requestRef.current !== requestId) {
          return;
        }

        console.error(error);
        setState({
          status: "error",
          message: LOAD_ERROR_MESSAGE,
          detail:
            error instanceof RateLimitedError
              ? RATE_LIMITED_DETAIL
              : LOAD_ERROR_DETAIL,
        });
      });
  }, [sectors, stages]);

  async function loadMore() {
    const current = state;

    if (
      current.status !== "ready" ||
      current.nextCursor === null ||
      current.loadingMore
    ) {
      return;
    }

    const requestId = requestRef.current;

    setState({ ...current, loadingMore: true, loadMoreError: null });

    try {
      const page = await fetchSearchPage(
        buildSearchUrl(sectors, stages, current.nextCursor),
      );

      if (requestRef.current !== requestId) {
        return;
      }

      setState((previous) =>
        previous.status === "ready"
          ? {
              status: "ready",
              profiles: [...previous.profiles, ...page.profiles],
              nextCursor: page.next_cursor,
              loadingMore: false,
              loadMoreError: null,
            }
          : previous,
      );
    } catch (error) {
      if (requestRef.current !== requestId) {
        return;
      }

      console.error(error);
      setState((previous) =>
        previous.status === "ready"
          ? {
              ...previous,
              loadingMore: false,
              loadMoreError:
                error instanceof RateLimitedError
                  ? RATE_LIMITED_DETAIL
                  : LOAD_MORE_ERROR_MESSAGE,
            }
          : previous,
      );
    }
  }

  return (
    <main className={styles.search}>
      <h1 className={styles.title}>Search</h1>

      <div className={styles.filters}>
        <fieldset className={styles.group}>
          <legend className={styles.legend}>Sector</legend>
          {SECTOR_SLUGS.map((sector) => (
            <label key={sector} className={styles.option}>
              <input
                type="checkbox"
                checked={sectors.includes(sector)}
                onChange={(event) => toggleSector(sector, event.target.checked)}
              />
              {SECTOR_LABELS[sector as keyof typeof SECTOR_LABELS]}
            </label>
          ))}
        </fieldset>

        <fieldset className={styles.group}>
          <legend className={styles.legend}>Stage</legend>
          {STAGE_SLUGS.map((stage) => (
            <label key={stage} className={styles.option}>
              <input
                type="checkbox"
                checked={stages.includes(stage)}
                onChange={(event) => toggleStage(stage, event.target.checked)}
              />
              {STAGE_LABELS[stage as keyof typeof STAGE_LABELS]}
            </label>
          ))}
        </fieldset>
      </div>

      {state.status === "idle" ? (
        <StateNotice
          title={EMPTY_FILTERS_MESSAGE}
          body={EMPTY_FILTERS_DETAIL}
        />
      ) : state.status === "loading" ? (
        <StateNotice
          busy
          title={LOADING_SEARCH_MESSAGE}
          body={LOADING_SEARCH_DETAIL}
        />
      ) : state.status === "error" ? (
        <StateNotice
          tone="danger"
          live="alert"
          title={state.message}
          body={state.detail}
        />
      ) : state.status === "empty" ? (
        <StateNotice
          title={EMPTY_RESULTS_MESSAGE}
          body={EMPTY_RESULTS_DETAIL}
        />
      ) : (
        <>
          <ul className={styles.grid}>
            {state.profiles.map((profile) => (
              <li key={profile.id} className={styles.row}>
                <ProfileCard
                  id={profile.id}
                  compact
                  headingLevel={2}
                  name={profile.name}
                  sector={profile.sector}
                  stage={profile.stage}
                  location={profile.location}
                />
                {profile.decision === null ? null : (
                  <p className={styles.decision}>
                    {DECISION_LABEL[profile.decision]}
                  </p>
                )}
              </li>
            ))}
          </ul>

          {state.nextCursor === null ? null : (
            <button
              type="button"
              className={styles.loadMore}
              disabled={state.loadingMore}
              onClick={loadMore}
            >
              {state.loadingMore ? "Loading…" : "Load more"}
            </button>
          )}

          {state.loadMoreError === null ? null : (
            <p role="alert" className={styles.loadMoreError}>
              {state.loadMoreError}
            </p>
          )}
        </>
      )}
    </main>
  );
}
