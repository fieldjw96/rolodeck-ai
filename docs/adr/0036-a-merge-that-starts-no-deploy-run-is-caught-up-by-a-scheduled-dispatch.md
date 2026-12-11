---
status: accepted
---

# A merge that starts no Deploy run is caught up by a scheduled dispatch

**This amends ADR 0014** on one point: what starts a deploy. ADR 0014 said merging to `main`
deploys, and `docs/deploying.md` said a Deploy run comes from a push to `main` "and on nothing
else but a manual `workflow_dispatch` run". Both now also admit a scheduled one. Nothing else in
ADR 0014 changes — not the step order, not the `main`-only guards, not the two database
credentials, not where they live.

## The problem

**A merge made by `github-actions[bot]` starts no push run, by design.** A pull request that
auto-merges under ADR 0012's ruleset is merged with a workflow's own `GITHUB_TOKEN`, and GitHub
deliberately starts no workflow run from an event created with that token, to keep a workflow
from triggering itself without end. `workflow_dispatch` and `repository_dispatch` are documented
as the only two exceptions.

So `deploy.yml`'s `push` trigger never fires for exactly the merges this repository makes most:
the unattended ones. Nothing goes red, no issue opens, and the alarms ADR 0014 built all stay
quiet, because none of them watches for a run that was never created. PR #513 merged at
2026-12-10T22:02:01Z and the newest Deploy run was still the push run from 21:40:26Z. Ticket
#489 had already read one instance of this as GitHub dropping a push trigger and answered it
with a `workflow_dispatch` trigger and a paragraph telling a person to press the button. That
was the right mechanism and the wrong diagnosis: the trigger is not dropped, it is never sent,
and it will never be sent.

## The decision

**A scheduled workflow notices a tip of `main` with no Deploy run and dispatches one.**
`.github/workflows/deploy-catch-up.yml` runs every 15 minutes, off the hour, and runs one npm
script. It dispatches if and only if both of these hold:

1. the tip commit of `main` is more than 10 minutes old by its committer date, and
2. `GET /repos/{repo}/actions/workflows/deploy.yml/runs?head_sha=<tip>` lists no run for that
   commit, of any event, status or conclusion.

The dispatch is exactly `POST /repos/{repo}/actions/workflows/deploy.yml/dispatches` with body
`{"ref":"main"}`. A merge that started no Deploy run therefore deploys within about 25 minutes:
the grace plus the cadence.

**The rule is a tested pure function, not a shell step.** `lib/deploy-catch-up/decision.ts`
decides, `scripts/deploy-catch-up.ts` is the API edge, and `scripts/deploy-catch-up-workflow.test.ts`
asserts the workflow's triggers, permissions, concurrency and the absence of any secret. This
is the same split `ingest-freshness.yml` uses and for a sharper version of the same reason: a
wrong rule here starts production deploys, or quietly stops starting them, and untested logic in
a `run:` block is how `ingest-run.yml`'s failure reporting came to be broken and stay broken.

**A failed or cancelled deploy is not retried.** A run of any status and conclusion counts
against the tip. That is deliberate: re-running a deploy is a person's decision, because the
reason it failed usually is too, and a catch-up that retried would turn one bad migration into a
redeploy every 15 minutes. Something that fails is already loud — ADR 0014's alarm issue — and
this ADR is about the case where nothing is loud at all.

**No PAT, no GitHub App, no machine account.** The whole point of using `workflow_dispatch` is
that it is one of the two events `GITHUB_TOKEN` may still start, so the catch-up needs only
`github.token`, with `contents: read` and `actions: write`. ADR 0017 recorded the machine-account
option as rejected on 2026-09-18 and this does not revisit it. Jack has no secret to create, and
ADR 0013's rule is untouched: `ROLODECK_INGEST_DATABASE_URL` is still the only database
credential a scheduled or repository-wide workflow may hold, and this one holds none.

**`deploy.yml` is not edited.** It already has the `workflow_dispatch` trigger, from Ticket #489.
A dispatched run is no more privileged than a push run, and the three guards ADR 0014 leans on
are what make that true: the job's `if: github.ref == 'refs/heads/main'` holds whichever trigger
started the run, the `production` environment's deployment branches are restricted to `main`, and
the job still refuses to ship a commit `main` has moved past. Those are exactly the properties a
catch-up must not weaken, so the safest change is the one that does not touch the file that holds
them.

## Rejected alternatives

- **A personal access token or a GitHub App on the merge, so the push trigger fires.** It works,
  and it is the usual answer. It also hands a credential that can push to `main` to whatever
  arms auto-merge, to fix a problem that a token with `actions: write` and no push rights
  already fixes. ADR 0017 rejected the machine-account shape of this in September; a PAT is the
  same trade with a worse rotation story.
- **Stop auto-merging, and have Jack merge.** That is ADR 0012's decision reversed, to buy a
  push event. The merge is not the thing that needs a person.
- **Have the merging workflow dispatch the deploy itself.** Tempting, and narrower in time — the
  deploy would start seconds after the merge rather than up to 25 minutes later. But it puts the
  guarantee in whatever armed the merge, which is a GitHub ruleset this repository does not own
  the behaviour of (ADR 0012), and it would catch nothing for a merge made any other way. The
  check asked here — "does the tip of `main` have a Deploy run" — is true or false independently
  of how the tip got there, which is why it also covers the push trigger genuinely being dropped,
  the case Ticket #489 thought it was fixing.
- **Watch for the absence and open an issue instead of deploying.** That is `ingest-freshness.yml`'s
  shape, and it is the right shape when the fix needs judgement. Here the fix is one API call with
  no decision left in it, and an issue would just be a slower way of pressing the button ADR 0014
  already documents.

## Consequences

A late push run and a dispatched run for the same commit can both exist. They queue in
`deploy.yml`'s `production` concurrency group, which never cancels a run in progress, and the
second redeploys the same commit harmlessly. The 10-minute grace is what makes that rare rather
than routine.

The catch-up is itself a scheduled workflow, so whatever would silence every scheduled workflow
at once — GitHub disabling them after a period of repository inactivity — would silence it too.
It cannot detect its own absence, the same limitation `ingest-freshness.yml` accepts, and the
manual **Run workflow** button stays the fallback.

A commit whose deploy was cancelled, including by the job's own 30-minute timeout, is a commit
this will never deploy. ADR 0014's alarm issue is what reports it, and a person re-runs the
latest Deploy run or merges again.

The evidence is GitHub's run history, which it eventually deletes — 90 days by default. A tip of
`main` that sat untouched for longer than that would, once its Deploy run aged out, look like a
commit that never had one, and be redeployed every 15 minutes. That is a repository nobody has
merged to in three months, and the cost is wasted Actions minutes redeploying a commit already
serving, not a wrong deploy. Noted rather than fixed, because fixing it means a second source of
truth for what has deployed, which is a bigger thing than the problem.
