# Deploying

This is a standard Next.js App Router project. `vercel.json` pins the install command, the
build command (`npm run build`) and the output directory (`.next`); `package.json`'s
`engines.node` pins the Node version, so Vercel builds with the same one CI does.

**Merging to `main` is deploying.** `.github/workflows/deploy.yml` runs on every push to `main`,
and otherwise only on a `workflow_dispatch` run against `main` (Ticket #489) — started either by
hand from the Actions tab's **Run workflow** button on this file, or by **Deploy catch-up**,
which notices a tip of `main` that got no Deploy run and starts one (Ticket #515; see
[Catching up a merge that started no deploy](#catching-up-a-merge-that-started-no-deploy)
below). Whichever starts it, the run stops at the first step that fails:

1. Installs dependencies, the Vercel CLI among them, and the smoke test's browser, with no
   secret in the environment. Then it checks the commit is still the tip of `origin/main`,
   checks every secret below is present, that both database URLs are Supabase pooler URLs, and
   that `MIGRATION_DATABASE_URL` is the session-mode pooler and the privileged connection, and
   checks the Vercel project is reachable. Nothing in production has changed yet, so a missing
   secret costs nothing. It does not yet check which role `SUPABASE_POOLER_URL` logs in as:
   migration 0012 is what creates that role, and this runs before migrations do.
2. Sets the three variables the running app reads in Vercel's Production environment, after
   failing if Vercel holds `SUPABASE_SECRET_KEY` or `SUPABASE_DB_URL`, and checks the two
   browser-visible ones round-trip exactly. Vercel applies them to new deployments only, so
   this changes nothing already serving.
3. Applies pending migrations with `npm run db:migrate`, wrapped in a 10-minute shell `timeout`
   (Ticket #489) so a hang fails this step well before the job's own 30-minute timeout, rather
   than being force-stopped by GitHub after it, which skips every step after it, including the
   one that opens an alarm issue — exactly what happened in the run for #488. Both halves of
   `db:migrate` — `drizzle-kit migrate` and `scripts/backfill-plain-visible-text.ts` — also
   connect with `lock_timeout` and `statement_timeout` set, so a statement stuck on a row lock
   held by a concurrent write fails with Postgres's own error well inside that 10 minutes; see
   `db/bounded-timeouts.ts`. The backfill logs one counts-only line per column as it finishes,
   so the log says which column a hang or failure was in. Production is a real Supabase
   project, so `db/testing/supabase-shim.sql` is never applied to it.
4. Now that migrations have run, checks `SUPABASE_POOLER_URL` logs in as `rolodeck_app` and
   not `postgres`. Failing here costs nothing further: migrations are idempotent and
   re-runnable, and nothing has deployed yet.
5. Checks `origin/main` has not moved, then deploys with `vercel deploy --prod`.
6. Runs `npm run smoke` against https://rolodeck-ai.vercel.app.

Re-running an old Deploy run fails at the tip-of-`main` check rather than rolling production
back: a re-run keeps its original commit, and drizzle, which applies only newer migrations,
would not stop it. To redeploy, re-run the latest one.

The CLI is the `vercel` devDependency, pinned exactly and run as `./node_modules/.bin/vercel`,
never `npx vercel@...`, whose unlocked dependencies would install inside a step holding the
token. Its dependency tree carried high and critical advisories, mostly in the builders and
dev server a remote `vercel deploy` never runs locally, and `package.json`'s `overrides` lift
each to a patched release so `npm audit` stays clean. Every one stays within its major except
undici, 5 to 6, which the CLI itself loads only when an HTTP proxy is configured.

That mechanism only works where a patched release exists to point at, which is not always. See
`docs/adr/0022`: the CI gate now covers what ships and reports the rest, because an advisory
with no fix anywhere in the dev tree had otherwise frozen the whole repository.

A failed migration means no deploy. Any failure, or a cancelled run such as one that hits the
job's 30-minute timeout, opens an issue titled
`Deploy to production failed: <step>` linking the run; while that issue is open, a repeat
failure comments on it rather than opening a second. See `docs/adr/0014` for why migrations run
here, unattended, and not when the app boots.

Vercel's own Git integration is not connected, and must stay that way: it deploys the moment a
commit lands, which would race the migration. `vercel.json` sets `git.deploymentEnabled` to
`false` so that reconnecting it by mistake still would not deploy on push.
`scripts/deploy-workflow.test.ts` asserts that, the trigger, the step order and the variables
below.

## The workflow's secrets

Set these by hand as secrets of a GitHub environment named `production` (Settings →
Environments), with its deployment branches limited to `main`. That restriction is what keeps
them from a job on any other branch, including a workflow a pull request adds of its own;
repository-level secrets would not be withheld from it.

| Secret                                 | What it is                                                                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `MIGRATION_DATABASE_URL`               | The privileged `postgres` connection migrations run as, through the session-mode pooler (`pooler.supabase.com`, port 5432). Not ingest's. |
| `SUPABASE_POOLER_URL`                  | The pooler URL the deployed app connects with, logging in as `rolodeck_app.<project-ref>`; set in Vercel as `DATABASE_URL`.               |
| `NEXT_PUBLIC_SUPABASE_URL`             | The project URL, as in `.env.example`.                                                                                                    |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | The publishable key, as in `.env.example`.                                                                                                |
| `VERCEL_TOKEN`                         | A Vercel access token for the account that owns the `rolodeck-ai` project.                                                                |
| `ROLODECK_SMOKE_EMAIL`                 | The account `npm run smoke` signs in as.                                                                                                  |
| `ROLODECK_SMOKE_PASSWORD`              | Its password.                                                                                                                             |

Both database URLs must be pooler URLs, and the workflow refuses anything else before it
touches production. Supabase's direct host `db.<ref>.supabase.co` is IPv6-only, and neither
GitHub's runners nor Vercel's functions have IPv6 outbound.

The two must also log in as different roles. The preflight refuses `MIGRATION_DATABASE_URL`
being `rolodeck_app.<project-ref>`, because applying DDL needs rights that role deliberately
lacks. The other direction — `SUPABASE_POOLER_URL` has to be `rolodeck_app.<project-ref>` and
not `postgres` — is checked later, by **Check the app role the migration created**, after
migrations have applied rather than in the preflight: migration 0012 is what creates
`rolodeck_app`, so a database that has never run it has no such role yet, and refusing the
secret for that before the migration gets a chance to run would deadlock every first deploy
(Ticket #203). `rolodeck_app` cannot bypass RLS and holds no table privilege until `asUser()`
drops it to `authenticated`, which is what makes a query that forgets its session fail instead
of returning somebody's rows (Ticket #188, `docs/adr/0005`).

### Setting the app's role up, by hand, once

Migration 0012 creates `rolodeck_app` itself, the first time it runs — nobody needs to create
the role. The only thing a person must do by hand is give it a password, because the migration
is committed and a password is not.

On a database that has only ever run migrations up to 0011, `rolodeck_app` does not exist yet,
so `SUPABASE_POOLER_URL` cannot name it yet either. Set it to any Supabase pooler URL for now —
the `postgres` one Supabase gives by default works — so the preflight's presence and
pooler-URL-shape checks pass; it does not yet check which role the string logs in as. The merge
runs migration 0012, which creates `rolodeck_app`, and then fails at **Check the app role the
migration created** naming the secret as wrong, since it still logs in as `postgres`. That
failure is expected and costs nothing: migrations already applied, and nothing has deployed.

Then, in the Supabase SQL editor, now that migration 0012 has run and the role exists:

1. `alter role rolodeck_app with password '<a long random password>';` Use letters and digits
   only: anything else has to be percent-encoded inside a connection string, and a wrong
   encoding fails as an authentication error rather than as a parse error.
2. Build the connection string from the pooler's, with `rolodeck_app.<project-ref>` as the user
   in place of `postgres.<project-ref>`, and the password from step 1. The dashboard's current
   path to it is the **Connect** button in the project's top bar, which offers Direct,
   Transaction pooler and Session pooler; take **Transaction pooler**, port 6543, since
   `db/connection.ts` sets `prepare: false` for it. Delete any query parameter the dashboard
   appends, such as `?pgbouncer=true`: the preflight allows none but `sslmode`.
3. Put it in the `production` environment as `SUPABASE_POOLER_URL`, replacing the placeholder.
   That is the only place it goes. The deploy writes Vercel's own `DATABASE_URL` from it — see
   **Set the production environment variables** in the workflow — so there is nothing to paste
   into the Vercel dashboard.

Re-run the Deploy run (or merge again) once step 3 is done. Migration 0012 is guarded with
`IF NOT EXISTS` and re-runs harmlessly, **Check the app role the migration created** now passes,
and the deploy ships. Until then, the workflow is behaving as intended: the role is the whole
guarantee, and nothing in this repository can change a GitHub secret on its own.

Note that a re-run of the _failed_ run will not do: it refuses to ship a commit `main` has moved
past, by design (Ticket #149). Re-run the Deploy run for the current tip, or merge anything.

### Running the app locally, without putting a credential in OneDrive

This section used to end by saying to put the same string in `.env.local` as `DATABASE_URL`.
**Do not.** This repository's working directory is itself a OneDrive-synced folder, and
CLAUDE.md's rule is absolute: secrets never enter OneDrive, "not in a `.env`, not in a script,
not temporarily". `.gitignore` does nothing about sync, version history, or a share link. The
instruction and the rule could not both be followed, and the rule wins.

Set `DATABASE_URL` as a **machine-level environment variable** instead, or keep it in a file
under `C:\agent-secrets`, which is on local disk and is where the other runtime credentials
already live. `next dev` reads the process environment, so an exported variable is all it wants,
and `C:\agent-runs\dev` is the working directory CLAUDE.md already nominates for a dev server
for the same reason.

`SUPABASE_SECRET_KEY` is deliberately not among them, and neither is
`ROLODECK_INGEST_DATABASE_URL`: the running app reads neither, so neither belongs in Vercel
either. The secret key is used only by `npm run account:provision`, which creates and rotates the
smoke test's one password account; the database
URL is ingest's. `npm run ingest:news` needs nothing beyond that database URL: News gathers for
the whole Catalogue, so there is no User for it to be told about (ADR 0022). If a user id for
News is still set anywhere — a Vercel variable, a GitHub secret, a shell profile — it is read by
nothing and can be deleted.

Two of these are database credentials, and CLAUDE.md otherwise allows only ingest's in GitHub
Actions. ADR 0014 is the ADR that widens that rule, and it widens it this far and no further:
`MIGRATION_DATABASE_URL` and `SUPABASE_POOLER_URL`, as secrets of the `production` environment
only, never as repository secrets. `scripts/deploy-workflow.test.ts` fails if the workflow names
any secret beyond the ones in this table.

`SUPABASE_DB_URL` is the name ADR 0013 retired; nothing reads it any more. The workflow no
longer sets it, and fails, before migrating, if Vercel's Production environment still holds it
or `SUPABASE_SECRET_KEY`. Remove either with `vercel env rm <name> production`, and keep
`deploy-rolodeck.ps1` from setting `SUPABASE_DB_URL` again.

The `build-with-documented-env` job in CI keeps `.env.example` honest: it builds with only
`.env.example`'s variables set, in a job with nothing else in its environment, so a variable
the app secretly needed but nobody documented fails there instead of in production.

## Running a deploy by hand

A merge that never started a Deploy run — Ticket #489's #487 — gets one from the Actions tab:
open `Deploy`, **Run workflow**, branch `main`. The job's `if:` and the `production`
environment's branch restriction both still apply, so running it against any other branch does
nothing. Everything in the numbered list above runs exactly as it would for a push,
tip-of-`main` checks included.

Ticket #489 read that merge as GitHub having dropped the push trigger. The next one, in Ticket
#515, turned out not to be dropped but never sent: see below. Either way this button is the
same answer, and since #515 nobody has to notice first — **Deploy catch-up** presses it.

## Catching up a merge that started no deploy

**A merge made by `github-actions[bot]` starts no push run, by design.** A pull request that
auto-merges is merged with a workflow's own `GITHUB_TOKEN`, and GitHub deliberately starts no
workflow run from an event created with that token — `workflow_dispatch` and
`repository_dispatch` are the only two exceptions. So `deploy.yml`'s `push` trigger never fires
for such a merge. Nothing goes red anywhere; production simply stops moving. PR #513 merged at
2026-12-10T22:02:01Z and the newest Deploy run was still the push run from 21:40:26Z.

`.github/workflows/deploy-catch-up.yml` closes that gap. Every 15 minutes, off the hour, it asks
GitHub two questions and starts a deploy only if both answers say to:

1. Is the tip commit of `main` more than **10 minutes** old by its committer date? The grace is
   what keeps it from racing a push run that is queued but not yet listed.
2. Does `GET /repos/.../actions/workflows/deploy.yml/runs?head_sha=<tip>` list **no run at
   all** for that commit?

If so it posts `POST /repos/.../actions/workflows/deploy.yml/dispatches` with body
`{"ref":"main"}`, and nothing else. **A merge that started no Deploy run therefore deploys
within about 25 minutes** — the 10-minute grace plus the 15-minute cadence. The rule is a pure
function in `lib/deploy-catch-up/decision.ts`, the API edge is `scripts/deploy-catch-up.ts`, and
`scripts/deploy-catch-up-workflow.test.ts` asserts the workflow's own shape.

**It does not retry a failed or cancelled deploy.** A run of any event, status or conclusion
counts as "this commit has a Deploy run" — queued, in progress, succeeded, failed and cancelled
alike. So a deploy that went red stays red until a person looks at it, which is what the rest of
this document already says: re-running a deploy is a decision, because the reason it failed
usually is too. Re-run the latest Deploy run, or merge anything.

**It introduces no secret.** It names only `github.token`, declares no `environment:`, and asks
for exactly `contents: read` and `actions: write` — the narrowest permission that can dispatch a
workflow. No personal access token, no GitHub App and no machine account; ADR 0017 rejected the
machine-account option in September and ADR 0036 keeps it rejected. The dispatched run is no more
privileged than a push run: `deploy.yml`'s job `if:`, the `production` environment's `main`-only
deployment branches, and the two tip-of-`main` checks all still apply, which is why ADR 0036
needed no edit to `deploy.yml`.

It is itself a scheduled workflow, so whatever would silence every scheduled workflow at once —
GitHub disabling them after a period of repository inactivity, say — would silence it too. That
is accepted rather than solved, the same way `ingest-freshness.yml` accepts it. The manual
**Run workflow** button above is the fallback.

## Break glass: deploying by hand outside GitHub Actions

`C:\agent-runs\deploy-rolodeck.ps1` on the operations machine deploys the current `origin/main`
from there, reading `C:\agent-secrets\rolodeck-ai.env`. Use it when GitHub Actions is down, or
when the workflow itself is what broke — a `workflow_dispatch` run is the right tool for nearly
everything else, and for a merge that simply never got a Deploy run **Deploy catch-up** starts
one without being asked:

```
powershell -ExecutionPolicy Bypass -File C:\agent-runs\deploy-rolodeck.ps1
```

It sets the app's variables and deploys, but it does **not** apply migrations, and it does not
check that `SUPABASE_DB_URL` is absent from Vercel, as the workflow does. If `main`
has any production lacks, run `npm run db:migrate` against production first. Its comments
record the two failures the workflow is built not to repeat: a UTF-8 BOM that PowerShell
prepends to a piped value, and the IPv6-only direct database host.

## Smoke testing a deployment

```
ROLODECK_SMOKE_EMAIL=... ROLODECK_SMOKE_PASSWORD=... npm run smoke
npm run smoke -- http://localhost:3000
```

Signs in to a running deployment and checks that `/login` offers Google, that the unlisted
`/login/password` form renders, that signing in through it lands on the Deck, that the Deck
deals a Company Profile out of Postgres, and that the Watchlist, News, Diary, Search and
Settings tabs each render. Exits non-zero if any of that fails.

**It writes nothing.** It never Keeps or Passes. Destructive testing belongs in
`npm run test:e2e:db`, which runs against a throwaway Postgres and a throwaway user; this
one runs against the real deployment and the real smoke-test account, so a Keep here would
put a Company Profile on that account's Watchlist that nobody chose.

It exists for the class of failure a diff cannot show. Both real bugs in the first
deployment were of that kind: a UTF-8 BOM prepended to an environment variable, so every
sign-in failed against a URL that looked correct, and a database host that resolves locally
but not from a serverless function. Tests and review passed both.

## Smoke testing on a schedule

`npm run smoke` only used to run as the last step of a deploy, so production could break
between merges — an expired Supabase key, a paused project, a Vercel incident — with nothing
to notice until the next one happened to touch it. `.github/workflows/production-smoke.yml`
runs the same script every six hours (`41 */6 * * *`, off the hour for the reason
`ingest-freshness.yml` gives) and on `workflow_dispatch`, in the same `production` environment
as the deploy but naming only `ROLODECK_SMOKE_EMAIL` and `ROLODECK_SMOKE_PASSWORD`.

A failure opens or comments on an issue titled `Production smoke test failing`, with the
redacted check summary as its body; a passing run closes that issue itself. That title prefix
is deliberately not a prefix of `deploy.yml`'s `Deploy to production failed`, or the reverse,
so the two alarms can never match each other's issues — a breakage both catch produces two
issues, one per alarm, closed independently.

## Production runtime error alarm

`.github/workflows/production-runtime-errors.yml` is this repository's stand-in for #378's
parked Sentry integration. Every hour it reads production's own runtime error logs and 5xx
request records through the Vercel CLI already used above, in the same `production`
environment, naming only the existing `VERCEL_TOKEN` — no new secret. An hourly cron because
Vercel's Hobby plan keeps runtime logs for one hour, so waiting longer would miss a window
entirely. A window with any error-or-fatal log line or any 5xx request opens or comments on an
issue titled `Production runtime errors`; a clean window closes it. Because the repository is
public, the issue body is an aggregate only — counts, the window, a table of route and status
with query strings stripped, and a handful of redacted sample messages — never a raw log line,
an email address, or a user id; see `lib/runtime-alarm`.
