# The review Gate

Every pull request here is reviewed by a second agent before it can merge, and in this repo
that review is the only thing between a Run's pull request and it merging itself. The branch
ruleset on `main` requires it: see `docs/adr/0012` for why GitHub enforces the merge rules
rather than the supervisor, and `docs/adr/0017` for why the three `.github/CODEOWNERS` paths
flag a change rather than gate it.

The Gate is `.github/workflows/claude-review.yml`. It waits for the pull request's other CI,
reads the Ticket the pull request closes and the diff, posts inline comments, and records
exactly one verdict — `APPROVE` or `REQUEST_CHANGES` — as a review on the pull request. On any
event other than `pull_request` it also posts a check run named `review` against the pull
request's head commit, which is the check the ruleset requires.

## Starting a review

Three triggers, and only one of them is any use from inside GitHub Actions.

- **`pull_request`**, on `opened`, `reopened` and `ready_for_review`. `synchronize` is
  deliberately absent: it reviewed every push, which cost 19 reviews in one day against four
  Runs. The consequence is that a pull request pushed to after its review keeps that verdict on
  an older commit, and its new head commit carries no `review` check at all.
- **`issue_comment`**, a comment beginning `/review`. This works when a person posts it and
  **does nothing at all when a workflow posts it**. GitHub raises no new workflow run from an
  event created with `GITHUB_TOKEN`, so a `/review` comment by `github-actions[bot]` is a
  comment and nothing more. Two such comments on PR #512 started no run, and that pull request
  sat green, approved and unmergeable.
- **`workflow_dispatch`**, with the pull request number as its one required input. This is the
  one trigger `GITHUB_TOKEN` is allowed to start, which is why anything automated uses it:

  ```
  gh workflow run claude-review.yml -f pull_request=<n>
  ```

  A dispatched run checks out `refs/pull/<n>/head` and leaves a `review` check on that head
  commit, exactly as a `/review` run does.

  Every dispatch `review-catch-up.yml` makes carries `github-actions[bot]` as its actor, and
  `claude-code-action` refuses to run for any actor that is not a human unless told otherwise:
  "Workflow initiated by non-human actor: github-actions (type: Bot)." Ticket #523 is
  `allowed_bots: github-actions` on that step, so a dispatch from the catch-up runs the reviewer
  instead of failing before it starts. A `/review` comment or a `pull_request` event is unaffected
  — both already carry a human actor.

Every run's name ends in `#<pull request number>`, whichever trigger started it, so a review
that is queued or still running for a given pull request can be found before it has posted
anything.

## The catch-up

`.github/workflows/review-catch-up.yml` is what notices a pull request nothing else will. It
runs every 15 minutes, and for each open, non-draft pull request into `main` it dispatches
`claude-review.yml` if and only if:

- the head commit's committer date is more than 10 minutes old, so a review already on its way
  from the `pull_request` event is not duplicated;
- no check run named `review` exists on that head SHA, of any status or conclusion — or every
  `review` check run on it is a failure or a cancellation and the most recent one failed because
  `claude-code-action` refused its actor (Ticket #523), which counts as having none; and
- no queued or in-progress `Claude Review` run is named for that pull request.

A head stuck on that bot-dispatch refusal is retried at most twice: the third time its only
`review` check runs are still all failed-for-that-reason, the catch-up leaves it alone rather than
dispatching every 15 minutes forever. The count is read straight from GitHub — how many `review`
check runs already sit on the head — so the catch-up holds no state of its own. Telling the
refusal apart from any other failure needs the actual run behind the check, since
`claude-review.yml`'s own check-posting step (deliberately unchanged, see Ticket #523) posts the
same generic summary either way: `scripts/review-catch-up.ts` finds the most recent completed
`claude-review.yml` run for that pull request, and reads its one job's log for the refusal's exact
text. `actions: write`, which the catch-up already holds to dispatch, is also what reads a run's
jobs and a job's log, so no new permission is needed.

It starts at most three reviews per pass, oldest head commit first. The rule is a pure function
in `lib/review-catch-up/rule.ts`, the GitHub calls are in `scripts/review-catch-up.ts`, and
both are covered by `npm run test`; the workflow itself is three steps of YAML whose shape
`scripts/review-catch-up-workflow.test.ts` asserts. It holds no secret: the job token is all it
uses, and `actions: write` is the only write permission it asks for.

`npm run review:catch-up` runs the same pass from a laptop, against any repository:

```
GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name npm run review:catch-up
```

## A pull request that edits the Gate cannot be reviewed

`claude-review.yml` ignores itself in its `pull_request` trigger, because
`claude-code-action` refuses to run a workflow that differs from the copy on the default
branch: the run failed in 18 seconds and left a red X on exactly the pull requests that fix
the reviewer. Not scheduling the job is honest where a red check would claim a review ran.

So a pull request that changes that file gets no `review` check, will not auto-merge, and has
to be merged by hand with the admin bypass `docs/adr/0017` describes. Say so plainly in its
body; nothing else will.
