import { PITCH } from "./labels";
import { PITCHES_END, PITCHES_PER_DAY, PITCHES_START } from "./pitches";

/**
 * `branchName` in foreman's `src/git.ts`. The branch is the only thing that ties a cloud Run,
 * a laptop Run and the pull request either of them opens to one Ticket.
 */
export function branchName(issue: number): string {
  return `ticket/${issue}`;
}

/**
 * `buildPrompt` in foreman's `src/prompt.ts`, word for word.
 *
 * Deliberately not reworded for the cloud. A Run that reads differently here would produce
 * differently shaped pull requests depending on which host happened to pick the Ticket up, and
 * the whole point of the backup is that nobody has to care which did. The two sentences that
 * sound laptop-specific are still true on a runner: the checkout is a git working tree on local
 * disk, and the Run is stopped without warning when the job's `timeout-minutes` runs out.
 *
 * The order of the steps is load-bearing, for the reason foreman's copy gives: the Run pushes
 * before it does anything slow, because a job that is killed takes its runner's disk with it,
 * and it opens the pull request last, because that is the finish signal the settle step reads.
 */
export function buildPrompt(
  ticket: { number: number; title: string; repo: string },
  branch: string,
  baseBranch: string,
): string {
  return [
    `You are completing GitHub issue #${ticket.number} in ${ticket.repo}: "${ticket.title}".`,
    "",
    "You are in a git worktree on local disk, already on the correct branch.",
    "",
    "Do this:",
    `1. Read the issue with: gh issue view ${ticket.number} --repo ${ticket.repo}`,
    "2. Read CLAUDE.md and CONTEXT.md if they exist, and any ADR the issue depends on.",
    "3. Plan the change before editing. State the plan, then implement it.",
    "4. Satisfy every Acceptance Criterion in the issue. Each one is meant to be checkable;",
    "   if one genuinely cannot be met, do the rest and say which and why in the pull request.",
    `5. Commit each piece as it stands up, and push to "${branch}" before you run anything`,
    `   that takes minutes. This branch was created fresh from "${baseBranch}", so if the`,
    `   remote already has "${branch}" from an earlier attempt, push with --force-with-lease.`,
    "   Replacing it is correct; the old attempt is superseded.",
    "6. Run the repo's own checks and get them passing, committing and pushing as you go.",
    "7. Review your own diff cold, as if someone else wrote it, and fix what you find.",
    `8. Open a pull request against "${baseBranch}" with "Closes #${ticket.number}" in the`,
    "   body. This comes last: it is what tells the supervisor the Run is done.",
    "",
    "Rules:",
    "- Do not merge the pull request. A human decides that.",
    "- Do not edit the issue's labels. The supervisor owns those.",
    "- Do not write secrets into any file. They are in your environment already.",
    "- Stay inside this worktree. Do not touch other repositories.",
    "- Do not run the repo's browser or end-to-end suites locally when CI runs them on the",
    "  pull request. CI is the authority on those and a red one comes back to you as a fix",
    "  Run, which is what that path is for. Run the fast checks here: types, lint, format,",
    "  unit tests.",
    "",
    "Opening the pull request is what marks this Run as finished, which is why it comes last.",
    "",
    "Your time is limited and you will be stopped when it runs out, without warning. Work so",
    "that being stopped costs you the last few minutes rather than everything: a push is the",
    "only thing that puts work somewhere this Run ending cannot reach. If you cannot finish,",
    "push what you have and open a draft pull request explaining where you got to.",
  ].join("\n");
}

/**
 * `buildScoutPrompt` in foreman's `src/prompt.ts`, word for word.
 *
 * A Scout suggests work; it does not do any. It is told what a good Pitch looks like and
 * where the repo's history is, and it ends by printing exactly three Pitches between markers
 * for the supervisor to file. It files nothing itself, so the count and the format are
 * enforced by a parse in code rather than by this prompt. Deliberately not reworded for the
 * cloud, the same reason `buildPrompt` above is not: a Scout that reads differently here would
 * propose differently shaped Pitches depending on which host happened to run it.
 *
 * Rejected Pitches are its memory. Nothing is stored anywhere else: what Jack closed as not
 * planned is the most direct statement available of what he does not want, and it is already
 * on GitHub.
 */
export function buildScoutPrompt(repo: string, date: string): string {
  return [
    `You are the Scout for ${repo}. Your job today, ${date}, is to propose exactly ${PITCHES_PER_DAY}`,
    "fixes or features worth building next. Jack reads them this morning and picks which become",
    "Tickets for the engineering agents. You change nothing: no files, no issues, no comments.",
    "",
    "You are in a read-only checkout of the repo's main branch on local disk.",
    "",
    "Learn the product first:",
    "1. Read CLAUDE.md, CONTEXT.md, README.md and every ADR under docs/. Use the vocabulary",
    "   CONTEXT.md defines. An ADR is a decision already made: never pitch against one.",
    "2. Read enough of the code to know what actually exists, not what the docs hope exists.",
    `3. Read what is already in flight, so you do not pitch it again:`,
    `     gh issue list --repo ${repo} --state open --limit 100`,
    `     gh pr list --repo ${repo} --state merged --limit 30`,
    `4. Read every past Pitch: gh issue list --repo ${repo} --label ${PITCH} --state all --limit 100 --json number,title,state,stateReason,labels`,
    "   - Open, or labelled pitch:picked: already on the table. Do not repeat it.",
    '   - Closed as not planned with no "Expired" comment: Jack rejected it. Do not pitch it or',
    "     a near variant, and read the rejections together for what they say about his taste.",
    '   - Closed as not planned with an "Expired" comment: nobody decided. Pitch it again only',
    "     if you now have stronger evidence for it.",
    "5. If the README names a live site, you may fetch it and look at what a user actually sees.",
    "",
    "What makes a good Pitch:",
    "- It moves the product toward what its docs say it is for. Bugs a user would hit and gaps",
    "  between the stated purpose and the shipped product beat polish.",
    "- It rests on evidence you can point at: a file and line, an issue, an ADR, a page on the",
    "  live site. A Pitch you cannot ground is a guess; leave it out.",
    "- It is one piece of work a single agent could finish in under an hour, or it says plainly",
    "  that it is larger and why it is still worth it.",
    "- The three are different from each other. Mix fixes and features when the repo supports it.",
    "",
    "When you are done, end your reply with the three Pitches as a JSON array between these",
    "markers, each on its own line, with nothing after the closing marker:",
    "",
    PITCHES_START,
    "[",
    "  {",
    '    "title": "short imperative title, under 70 characters",',
    '    "kind": "fix" or "feature",',
    '    "problem": "what is wrong or missing today, and who it affects",',
    '    "proposal": "what to build, in a few sentences. Not acceptance criteria.",',
    '    "evidence": "the files, issues, ADRs or pages that show the problem is real",',
    '    "size": "small", "medium" or "large"',
    "  }",
    "]",
    PITCHES_END,
    "",
    `Exactly ${PITCHES_PER_DAY}. Anything else is discarded and nothing reaches Jack today.`,
  ].join("\n");
}
