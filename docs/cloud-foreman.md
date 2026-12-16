# Cloud Foreman backup workflows

The laptop Foreman supervisor (`fieldjw96/foreman`) is the primary host that claims and builds
Tickets. When the laptop is offline, two cloud workflows act as backups, running in this repository:
the cloud build and the cloud Scout. Both coordinate with the laptop only through GitHub — through
issue labels and comments, never shared state — and both stop acting the moment the laptop reclaims
its role.

## Cloud Foreman - build (`cloud-foreman-build.yml`)

**Backs up**: the laptop Foreman's build runner, which claims and builds `status:ready` Tickets.

**Triggers**: runs on a schedule every 15 minutes, and also on any `issues` event where a label
named `status:ready` is added, plus manual dispatch via the Actions tab.

**How it works**: when the laptop Foreman is running, it claims a `status:ready` Ticket within
about five minutes of it being created. The cloud build waits for 20 minutes; if the laptop has
not claimed a Ticket by then, the cloud build claims it and runs the job. The 20-minute wait
ensures the cloud build takes over only when the laptop is definitely offline.

**Labels it reads and writes**: reads `status:ready` to find Tickets eligible to build, and writes
`status:running` on the issue to claim it.

**Secret it uses**: `CLAUDE_CODE_OAUTH_TOKEN` — the same OAuth token the review and ingest workflows
use, never its value. Set as a repository secret in GitHub.

**Run limits**: only one cloud build can run at a time, repository-wide. The laptop can run up to
three Runs in parallel (using its three worktrees), so the cloud is a backup and takes the fourth
slot if needed.

## Cloud Foreman Scout (`cloud-foreman-scout.yml`)

**Backs up**: the laptop Foreman's Scout, which proposes work by filing or expiring Pitch issues.

**Triggers**: runs on a schedule at 13:00 Pacific on Mondays and Thursdays. The schedule is defined
with two cron entries to handle daylight saving time (UTC-8 and UTC-7). Manual dispatch via the
Actions tab bypasses the hour check.

**How it works**: the Scout reads the repository and proposes work, changing nothing on its own. If
a Pitch issue already carries today's marker (or was created today Pacific time), the Scout knows
the laptop already ran and exits without filing new Pitches. Otherwise it generates a batch of
Pitches and applies them, expiring older undecided Pitches and filing new ones.

**Labels it reads and writes**: reads and writes `pitch` to organize proposal issues.

**Secret it uses**: `CLAUDE_CODE_OAUTH_TOKEN`, the same as the build.

## Related workflows

Both cloud builds coordinate with two other catch-up workflows that handle the same problem for
different hosts:

- **[`review-catch-up.yml`](../workflows/review-catch-up.yml)**: starts a review for a pull
  request whose head commit has no `review` check. See [`docs/review-gate.md`](review-gate.md).
- **[`deploy-catch-up.yml`](../workflows/deploy-catch-up.yml)**: starts a deploy for a tip of
  `main` that never got one because it was merged by `github-actions[bot]`. See
  [`docs/deploying.md`](deploying.md).

## Checking a run

**In the Actions tab**, open **Cloud Foreman - build** or **Cloud Foreman Scout** to see recent
runs. Each run is named with the issue number it built or the date it ran. Runs are listed with
status: queued, in progress, or completed (with conclusion: success, failure, skipped, or
cancelled).

**The run summary** appears in the job's last step ("Record what this run did" for the build).
Click the job name to see its full output, then scroll to the bottom to find the step summary and
the GitHub step summary link. The summary says:

- **Built Ticket #N** (build only): a Ticket was claimed and built. The summary names which
  branch it was built on, which model it used, the outcome of the Claude Code step, how it was
  settled, and whether earlier failures are recorded.
- **Built nothing**: the picker found no eligible Ticket to claim. This is normal when the laptop
  Foreman is running. The summary explains why the picker gave up — most commonly, `the picker did
not finish` if the job timed out or was cancelled, or the reason from the picker script.

If a run was **skipped**, it means the job's `if:` condition was not met — usually, an `issues`
trigger that did not add a `status:ready` label. If a run was **cancelled**, it was stopped by
the concurrency group (normally impossible for the build, since it is one at a time and
`cancel-in-progress: false`) or by GitHub due to a timeout or manual stop.
