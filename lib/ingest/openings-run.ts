import type { Database } from "../../db/connection";
import type { JobPostingRejection } from "./job-postings";
import {
  recordBoardCheck,
  recordBoardsSought,
  selectOpeningsCandidates,
  type OpeningsCandidate,
} from "../../db/openings";
import { careersPageLink, jobBoardFromHtml } from "./job-board";
import type { JobBoardClient } from "./job-board-fetch";
import { parseJobBoard } from "./job-postings";
import type { TeamSiteClient } from "./team-page-fetch";

/**
 * Open roles, end to end: find the board a company's own site links to, read it, and store what
 * it lists as open. See docs/adr/0029.
 *
 * Two clients, because two very different things are fetched. A company's own site goes through
 * `createTeamSiteClient`, which obeys `robots.txt`, stays on the one site and asks for a page a
 * second per host — it reads whatever host a Company Profile names, so the rules are enforced
 * there. A board goes through `createJobBoardClient`, which knows the three documented
 * endpoints. Neither is called from here in a test: both are injected.
 */

/**
 * How many Company Profiles one run checks. The cheap case is a company whose board is already
 * known: one request, so 300 of those is five minutes of wall clock at one request a second per
 * host across three hosts. The dear case is a company whose site has never been read — a
 * `robots.txt`, a homepage and perhaps a careers page, on a host of its own — and at a daily run
 * 300 works through the Catalogue's roughly 6,500 Profiles with a website in about three weeks,
 * then keeps every board no more than that stale.
 */
export const OPENINGS_PER_RUN = 300;

/** What one candidate's check came to. Counted in the report below, and nothing else. */
export type OpeningsOutcome =
  /** The company's pages linked no board. */
  | "no_link"
  /** `robots.txt` refused the page the board link would have been on. */
  | "robots_refused"
  /** The board answered 404; its postings are all closed. */
  | "board_gone"
  /** The board answered, and was read. */
  | "boards_read"
  /** The board, or the company's own site, could not be read at all. */
  | "failed";

export type OpeningsRejection = JobPostingRejection & {
  /** Which company's board stated it, so a rejection can be acted on. */
  readonly company: string;
};

export type OpeningsReport = {
  readonly taken: number;
  readonly noLink: number;
  readonly robotsRefused: number;
  readonly boardGone: number;
  readonly boardsRead: number;
  /** Boards that could not be read at all: the network, or this code, being broken. */
  readonly boardsFailed: number;
  readonly postingsOpen: number;
  readonly postingsClosed: number;
  readonly internshipsOpen: number;
  readonly rejections: readonly OpeningsRejection[];
  readonly failures: readonly string[];
};

const EMPTY: OpeningsReport = {
  taken: 0,
  noLink: 0,
  robotsRefused: 0,
  boardGone: 0,
  boardsRead: 0,
  boardsFailed: 0,
  postingsOpen: 0,
  postingsClosed: 0,
  internshipsOpen: 0,
  rejections: [],
  failures: [],
};

/**
 * Where a candidate's board came from, or why there is none to read. A stored board whose last
 * check was `ok` is used as it stands and the company's site is not read again; anything else
 * sends us to the site, so a company that has moved from one ATS to another is picked up by the
 * first run after its old board stops answering.
 */
type BoardToCheck = {
  readonly provider: Parameters<JobBoardClient["get"]>[0];
  readonly board: string;
  readonly boardUrl: string;
};

type BoardSearch =
  | { readonly kind: "board"; readonly board: BoardToCheck }
  | { readonly kind: "no_link" }
  | { readonly kind: "robots_refused" }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * The board a candidate's own site links to: its homepage, and failing that at most one
 * same-site page whose path looks like a careers page.
 *
 * **No board name is ever built from the company's name, slug or domain.** A link or nothing;
 * see `jobBoardFromHtml`.
 */
export async function findBoard(
  candidate: OpeningsCandidate,
  site: TeamSiteClient,
): Promise<BoardSearch> {
  const home = await site.get(candidate.website);

  if (home.kind === "disallowed") {
    return { kind: "robots_refused" };
  }
  if (home.kind === "failed") {
    return { kind: "failed", reason: `${candidate.website} ${home.reason}` };
  }

  const linked = jobBoardFromHtml(home.html, home.url);
  if (linked !== null) {
    return {
      kind: "board",
      board: { ...linked, boardUrl: home.url },
    };
  }

  const careers = careersPageLink(home.html, home.url);
  if (careers === null) {
    return { kind: "no_link" };
  }

  const page = await site.get(careers);
  if (page.kind !== "page") {
    // A careers page that is refused or gone costs only itself: the homepage linked no board,
    // which is the same answer as having looked everywhere this run looks.
    return { kind: "no_link" };
  }

  const onCareers = jobBoardFromHtml(page.html, page.url);

  return onCareers === null
    ? { kind: "no_link" }
    : { kind: "board", board: { ...onCareers, boardUrl: page.url } };
}

export type OpenRolesOptions = {
  /** The company's own site. See `createTeamSiteClient`. */
  readonly site: TeamSiteClient;
  /** The three board APIs. See `createJobBoardClient`. */
  readonly boards: JobBoardClient;
  readonly limit?: number;
  readonly now?: Date;
};

/**
 * One run: take the candidates, find or reuse each one's board, read it, and write what it
 * lists. Returns what happened, for the job summary and for the exit code.
 */
export async function readOpenRoles(
  db: Database,
  {
    site,
    boards,
    limit = OPENINGS_PER_RUN,
    now = new Date(),
  }: OpenRolesOptions,
): Promise<OpeningsReport> {
  const candidates = await selectOpeningsCandidates(db, { limit });

  let report: OpeningsReport = { ...EMPTY, taken: candidates.length };
  const sought: string[] = [];

  for (const candidate of candidates) {
    const stored = candidate.board;
    let toCheck: BoardToCheck;

    if (stored !== null && stored.status === "ok") {
      // The page this board was found on, as stored: a check that reuses a board does not read
      // that page again, so it writes back the same link rather than inventing a new one.
      toCheck = {
        provider: stored.provider,
        board: stored.board,
        boardUrl: stored.boardUrl,
      };
    } else {
      const found = await findBoard(candidate, site);
      sought.push(candidate.profileId);

      if (found.kind !== "board") {
        report = {
          ...report,
          noLink: report.noLink + (found.kind === "no_link" ? 1 : 0),
          robotsRefused:
            report.robotsRefused + (found.kind === "robots_refused" ? 1 : 0),
          boardsFailed: report.boardsFailed + (found.kind === "failed" ? 1 : 0),
          failures:
            found.kind === "failed"
              ? [...report.failures, `${candidate.name}: ${found.reason}`]
              : report.failures,
        };
        continue;
      }

      toCheck = found.board;
    }

    const response = await boards.get(toCheck.provider, toCheck.board);

    if (response.kind === "failed") {
      report = {
        ...report,
        boardsFailed: report.boardsFailed + 1,
        failures: [
          ...report.failures,
          `${candidate.name}: ${response.url} ${response.reason}`,
        ],
      };
      continue;
    }

    if (response.kind === "gone") {
      const written = await recordBoardCheck(db, {
        check: {
          ...toCheck,
          profileId: candidate.profileId,
          status: "gone",
          postings: [],
        },
        at: now,
      });

      report = {
        ...report,
        boardGone: report.boardGone + 1,
        postingsClosed: report.postingsClosed + written.closed,
      };
      continue;
    }

    const parsed = parseJobBoard(toCheck.provider, response.body);

    if (!parsed.success) {
      // The board answered and its shape has changed. Named, counted as a failure, and nothing
      // is written: per CLAUDE.md a Source that changes shape fails loudly rather than storing
      // whatever survived.
      report = {
        ...report,
        boardsFailed: report.boardsFailed + 1,
        rejections: [
          ...report.rejections,
          { company: candidate.name, ...parsed.rejection },
        ],
        failures: [
          ...report.failures,
          `${candidate.name}: ${response.url} answered a shape this cannot read (${parsed.rejection.field})`,
        ],
      };
      continue;
    }

    const written = await recordBoardCheck(db, {
      check: {
        ...toCheck,
        profileId: candidate.profileId,
        status: "ok",
        postings: parsed.postings,
      },
      at: now,
    });

    report = {
      ...report,
      boardsRead: report.boardsRead + 1,
      postingsOpen: report.postingsOpen + written.open,
      postingsClosed: report.postingsClosed + written.closed,
      internshipsOpen: report.internshipsOpen + written.internships,
      rejections: [
        ...report.rejections,
        ...parsed.rejections.map((rejection) => ({
          company: candidate.name,
          ...rejection,
        })),
      ],
    };
  }

  await recordBoardsSought(db, { profileIds: sought, at: now });

  return report;
}

/**
 * A run fails only when it asked for boards and every one of those requests failed: that is the
 * network, or this code, being broken. A run that read every board and found nobody hiring is a
 * success, and so is one that found no board links at all — per the Ticket's own measurement,
 * most companies link none.
 */
export function openingsRunFailed(report: OpeningsReport): boolean {
  const attempted = report.boardsRead + report.boardGone + report.boardsFailed;
  return attempted > 0 && report.boardsFailed === attempted;
}

export function summariseOpeningsRun(report: OpeningsReport): string {
  return [
    `Open roles: ${report.taken} Company Profiles taken.`,
    `  no_link: ${report.noLink}`,
    `  robots_refused: ${report.robotsRefused}`,
    `  board_gone: ${report.boardGone}`,
    `  boards_read: ${report.boardsRead}`,
    `  boards_failed: ${report.boardsFailed}`,
    `  postings_open: ${report.postingsOpen}`,
    `  postings_closed: ${report.postingsClosed}`,
    `  internships_open: ${report.internshipsOpen}`,
    ...report.rejections.map(
      (rejection) =>
        `  rejected ${rejection.company}: ${rejection.field} ${rejection.reason}`,
    ),
    ...report.failures.map((failure) => `  failed: ${failure}`),
  ].join("\n");
}
