import path from "node:path";

/**
 * Where the team-page enrichment's three steps hand work to one another.
 *
 * The workflow sets `TEAM_PAGES_DIR` to a directory *inside* the checked-out repository
 * (`.team-pages` under `$GITHUB_WORKSPACE`). Claude Code's Read/Glob/Write tools are scoped to
 * the working directory: paths under `/tmp` are outside it, and the model step then often exits
 * `subtype=success` after a handful of turns with zero answer files (Ticket #533). A local run
 * defaults to the same `.team-pages` folder under `cwd` so gather → model → apply stay aligned.
 */
export function teamPagesDirectory(): string {
  return process.env.TEAM_PAGES_DIR ?? path.join(process.cwd(), ".team-pages");
}
