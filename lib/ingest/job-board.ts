import type { LinkedBoardProvider } from "../../db/opening-input";
import { decodeEntities } from "./entities";
import { sameSite } from "./team-page";

/**
 * Finding the job board a company's own site links to. Pure, like every parser under
 * `lib/ingest`: the fetching of the company's pages is `team-page-fetch.ts`'s and the fetching
 * of the board itself is `job-board-fetch.ts`'s. See docs/adr/0029.
 *
 * **No board name is ever built from a company's name, slug or domain.** A board is a link on
 * the company's own page or it does not exist, because a guessed name is a claim about a company
 * that nothing stated: measured on 2026-11-30, guessing board names from YC slugs found a board
 * for 25 of 149 companies, and name equality cannot rule out a namesake — `jobs.lever.co/apollo`
 * is some Apollo, not necessarily the one on the card. The ADR records the measurement.
 */

export type JobBoardLink = {
  readonly provider: LinkedBoardProvider;
  readonly board: string;
};

/**
 * A board's own name, as it appears in a board URL. Deliberately narrow: all three providers
 * mint these as slugs, and anything else in that position is a path this code has misread
 * rather than a board — `jobs.lever.co/` with nothing after it, say.
 */
const BOARD_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The five link shapes a board is recognised by, in the order they are tried for one link. Each
 * takes an absolute URL and answers with the board's name, or null when that URL is not one of
 * its provider's boards.
 *
 * The Greenhouse embed comes first because it is the one whose board name is in the query string
 * rather than the path: `boards.greenhouse.io/embed/job_board?for=<board>` would otherwise read
 * as a board called `embed`.
 */
const PATTERNS: readonly {
  readonly provider: LinkedBoardProvider;
  readonly boardIn: (url: URL) => string | null;
}[] = [
  {
    // boards.greenhouse.io/embed/job_board?for=<board>
    provider: "greenhouse",
    boardIn: (url) =>
      host(url) === "boards.greenhouse.io" &&
      /^\/embed\/job_board\/?$/.test(url.pathname)
        ? url.searchParams.get("for")
        : null,
  },
  {
    // jobs.ashbyhq.com/<board>
    provider: "ashby",
    boardIn: (url) =>
      host(url) === "jobs.ashbyhq.com" ? firstSegment(url) : null,
  },
  {
    // boards.greenhouse.io/<board> and job-boards.greenhouse.io/<board>
    provider: "greenhouse",
    boardIn: (url) =>
      host(url) === "boards.greenhouse.io" ||
      host(url) === "job-boards.greenhouse.io"
        ? firstSegment(url)
        : null,
  },
  {
    // jobs.lever.co/<board>
    provider: "lever",
    boardIn: (url) =>
      host(url) === "jobs.lever.co" ? firstSegment(url) : null,
  },
];

function host(url: URL): string {
  return url.hostname.toLowerCase();
}

function firstSegment(url: URL): string | null {
  return (
    url.pathname.split("/").filter((segment) => segment.length > 0)[0] ?? null
  );
}

/**
 * Every URL the page points at, in document order: the `href` of a link and the `src` of an
 * embed alike. Both, because a Greenhouse board is as often an `<iframe>` or a `<script>` on a
 * company's careers page as it is a link to click.
 *
 * Resolved against `pageUrl`, so a relative or protocol-relative URL is read the way a browser
 * reads it, and a value that is not a URL at all is skipped rather than raising.
 */
function linkedUrls(html: string, pageUrl: string): URL[] {
  const page = new URL(pageUrl);
  const urls: URL[] = [];

  for (const match of html.matchAll(
    /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
  )) {
    const raw = decodeEntities(match[1] ?? match[2] ?? "").trim();

    try {
      const url = new URL(raw, page);
      if (url.protocol === "https:" || url.protocol === "http:") {
        urls.push(url);
      }
    } catch {
      continue;
    }
  }

  return urls;
}

/**
 * The board the page links to, or null. The first link matching any pattern wins, in the page's
 * own document order — a page linking two providers is a company that has moved from one to the
 * other and left the old link in the footer, and the one it leads with is the better guess at
 * which is current.
 */
export function jobBoardFromHtml(
  html: string,
  pageUrl: string,
): JobBoardLink | null {
  for (const url of linkedUrls(html, pageUrl)) {
    for (const { provider, boardIn } of PATTERNS) {
      const board = boardIn(url);

      if (board !== null && BOARD_NAME.test(board)) {
        return { provider, board };
      }
    }
  }

  return null;
}

/**
 * Words in a link's path that mark a page as the one where a company puts its board. Matched on
 * the path alone rather than on the link's text as well, which is what `teamPageLinks` does:
 * a careers page is named in its URL by near-universal convention, and matching link text would
 * make every "we're hiring" line in a blog post a candidate.
 */
const CAREERS_PATH = /(careers|jobs|join|join-us|work-with-us)\b/i;

/**
 * The one page beyond the homepage the Open roles run may read: the first same-site link whose
 * path looks like a careers page, or null.
 *
 * One, not two as the team-page enrichment allows itself, because the board link is on the
 * careers page or it is nowhere — and because this run reads up to
 * `OPENINGS_PER_RUN` companies rather than forty. `sameSite` is the rule
 * `team-page-fetch.ts` holds redirects to, so "own site" means the same thing here as there.
 */
export function careersPageLink(html: string, pageUrl: string): string | null {
  const page = new URL(pageUrl);

  for (const url of linkedUrls(html, pageUrl)) {
    if (!sameSite(url, page) || url.pathname === "/") {
      continue;
    }

    if (CAREERS_PATH.test(url.pathname)) {
      url.hash = "";
      return url.toString();
    }
  }

  return null;
}
