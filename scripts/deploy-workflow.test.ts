// @vitest-environment node
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { DEFAULT_BASE_URL } from "../lib/smoke/options";
import { APP_ROLE } from "../lib/supabase/env";

/**
 * Ticket #137: the production deploy workflow's guarantees, asserted against the file itself.
 *
 * `@vitest-environment node`: jsdom's URL implementation does not resolve a directory-style
 * (trailing-slash) `file:` URL the way Node's does, which the VERCEL_TOKEN describe block below
 * needs for `readdirSync`. Same reason `production-smoke-workflow.test.ts` carries the pragma.
 *
 * The workflow writes to the production database with nobody watching, so the properties
 * that make that safe are checked here rather than left to a comment: it runs for `main`
 * alone, and for the tip of `main` alone, it migrates before it deploys, a failed step stops
 * everything after it, no secret is present while dependencies install, and it hands Vercel
 * the three variables the running app reads and no others. See docs/adr/0014.
 */

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const stringMap = z.record(z.string(), z.string());

const stepSchema = z.object({
  id: z.string(),
  name: z.string(),
  if: z.string().optional(),
  run: z.string().optional(),
  env: stringMap.optional(),
  "continue-on-error": z.unknown().optional(),
});

const workflowSchema = z.object({
  on: z.record(z.string(), z.unknown()),
  env: stringMap.optional(),
  concurrency: z.object({
    group: z.string(),
    "cancel-in-progress": z.boolean(),
  }),
  jobs: z.record(
    z.string(),
    z.object({
      if: z.string(),
      environment: z.string(),
      env: stringMap.optional(),
      "timeout-minutes": z.number(),
      steps: z.array(stepSchema),
    }),
  ),
});

const workflow = workflowSchema.parse(
  parse(read("../.github/workflows/deploy.yml")),
);

const jobs = Object.values(workflow.jobs);
const job = jobs[0]!;
type Step = z.infer<typeof stepSchema>;

function step(id: string): Step {
  const found = job.steps.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no step with id "${id}"`);
  return found;
}

const indexOf = (id: string): number => job.steps.indexOf(step(id));

/** The one place a run may name either credential: the loop that fails if Vercel holds it. */
const FORBIDDEN_IN_VERCEL =
  "for name in SUPABASE_SECRET_KEY SUPABASE_DB_URL; do";

describe("the production deploy workflow", () => {
  it("has exactly one job, so the ordering below is the whole story", () => {
    expect(jobs).toHaveLength(1);
  });

  it("is triggered by a push to main, or by hand, and by nothing else", () => {
    // Ticket #489: workflow_dispatch lets a merge that never started a Deploy run (GitHub
    // occasionally drops the push trigger) be shipped without re-pushing anything. It carries
    // no `branches` filter of its own — workflow_dispatch has none to give — which is exactly
    // why the job's own `if:`, asserted below, checks the ref rather than trusting the trigger.
    expect(workflow.on).toEqual({
      push: { branches: ["main"] },
      workflow_dispatch: {},
    });
  });

  it("refuses to run for any other ref even if a trigger is added later", () => {
    // Exact, not `toContain`: `... || true` would contain the right words and guard nothing.
    // Checks only the ref, not `github.event_name`, so the same line covers a workflow_dispatch
    // run as well as a push — a manual run against any ref but `main` still does nothing.
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
  });

  it("runs in the production environment, whose secrets are restricted to main", () => {
    expect(job.environment).toBe("production");
  });

  it("hands secrets only to the steps that name them", () => {
    expect(JSON.stringify(workflow.env ?? {})).not.toContain("secrets.");
    expect(JSON.stringify(job.env ?? {})).not.toContain("secrets.");
  });

  it("gives the checkout, setup, install and browser steps no env at all", () => {
    // `npm ci` and `playwright install` run code nobody here reviewed. No `env` at all, not
    // merely none naming a secret, so nothing can be slipped in beside them later.
    for (const id of ["checkout", "setup_node", "install", "browsers"]) {
      expect(step(id).env, `step "${id}" must have no env`).toBeUndefined();
    }
    const firstWithEnv = job.steps.findIndex((s) => s.env !== undefined);
    expect(firstWithEnv).toBeGreaterThan(indexOf("browsers"));
  });

  it("runs the Vercel CLI from the lockfile, never through npx", () => {
    // npx pins only the top-level package; its dependencies resolve unlocked, and their install
    // scripts would run inside a step holding VERCEL_TOKEN.
    const pkg = z
      .object({ devDependencies: z.object({ vercel: z.string() }) })
      .parse(JSON.parse(read("../package.json")));
    expect(pkg.devDependencies.vercel).toMatch(/^\d+\.\d+\.\d+$/);

    const lock = z
      .object({
        packages: z.object({
          "node_modules/vercel": z.object({ version: z.string() }),
        }),
      })
      .parse(JSON.parse(read("../package-lock.json")));
    expect(lock.packages["node_modules/vercel"].version).toBe(
      pkg.devDependencies.vercel,
    );

    // Every invocation, skipping `echo` lines, where a command is advice to a human.
    const calls = job.steps
      .flatMap((s) => (s.run ?? "").split("\n"))
      .filter((line) => !/^\s*echo\b/.test(line))
      .flatMap((line) =>
        [...line.matchAll(/[^\s(]*vercel(@\S*)? (deploy|env)\b/g)].map(
          (match) => match[0],
        ),
      );
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call).toMatch(/^\.\/node_modules\/\.bin\/vercel (deploy|env)$/);
    }
    for (const s of job.steps) {
      // Case-insensitive, so `npx "$VERCEL_CLI"` is caught as well as `npx vercel@...`.
      expect(s.run ?? "").not.toMatch(/npx[^\n]*vercel/i);
    }
    expect(job.env ?? {}).not.toHaveProperty("VERCEL_CLI");
  });

  it("checks the commit is still the tip of main before migrating and again before deploying", () => {
    // A re-run keeps the original commit, so without this it would deploy old code behind the
    // newer schema, and drizzle, which only applies newer migrations, would not notice.
    const before = step("tip_before_migrate");
    const again = step("tip_before_deploy");
    expect(again.run).toBe(before.run);
    expect(before.run).toContain(
      "git fetch --no-tags --depth=1 origin +refs/heads/main:refs/remotes/origin/main",
    );
    expect(before.run).toContain('if [ "$main_sha" != "$GITHUB_SHA" ]; then');
    // Both SHAs named in the failure, so the log says which run to re-run instead.
    expect(before.run).toMatch(/::error::.*\$GITHUB_SHA.*\$main_sha/);
    for (const s of [before, again]) {
      expect(s.env, `step "${s.id}" must hold no secret`).toBeUndefined();
    }

    // Before any step that holds a secret, so a stale run sets nothing in Vercel either.
    const firstWithEnv = job.steps.findIndex((s) => s.env !== undefined);
    expect(indexOf("tip_before_migrate")).toBeLessThan(firstWithEnv);
  });

  it("queues a second merge behind a run in progress rather than cancelling it", () => {
    // A cancelled run can stop between migrating and deploying.
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
  });

  it("sets the environment, then migrates, then deploys, then smoke tests", () => {
    const order = [
      "tip_before_migrate",
      "preflight",
      "link",
      "environment",
      "migrate",
      "verify_app_role",
      "tip_before_deploy",
      "deploy",
      "smoke",
    ].map(indexOf);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("puts nothing between the migration and the deploy but the app-role and tip-of-main checks", () => {
    // Once the schema has moved, anything that fails before the deploy strands it ahead of the
    // running code. Those two checks are the deliberate exceptions: the app's role cannot be
    // verified until the migration that creates it has run (Ticket #203), and the tip-of-main
    // check is repeated because migrating took time.
    const between = job.steps
      .slice(indexOf("migrate") + 1, indexOf("deploy"))
      .map((s) => s.id);
    expect(between).toEqual(["verify_app_role", "tip_before_deploy"]);
  });

  it("lets nothing run after a failed step except the failure report", () => {
    const last = job.steps.at(-1)!;
    expect(last.id).toBe("report");
    // `cancelled()` too: `timeout-minutes` cancels the job rather than failing it, and a run
    // that hangs after migrating is the one that most needs reporting.
    expect(last.if).toBe("failure() || cancelled()");

    for (const s of job.steps.slice(0, -1)) {
      expect(s.if, `step "${s.id}" must not have an if:`).toBeUndefined();
      expect(
        s["continue-on-error"],
        `step "${s.id}" must not continue on error`,
      ).toBeUndefined();
    }
  });

  it("names every step in the failure report, so the issue says which one broke", () => {
    const failedStep = step("report").env?.FAILED_STEP ?? "";
    for (const s of job.steps.slice(0, -1)) {
      // A step stopped by a timeout has the outcome `cancelled`, not `failure`.
      expect(failedStep).toContain(
        `(steps.${s.id}.outcome == 'failure' || steps.${s.id}.outcome == 'cancelled') && '${s.name}'`,
      );
    }
  });

  it("does not demand the app's role before the migration that creates it exists", () => {
    // Ticket #203: migration 0012 creates `rolodeck_app`. A database that has never run it has
    // no such role, so a check for it here would refuse every first deploy forever. The
    // preflight may still check that MIGRATION_DATABASE_URL is the privileged connection, and
    // that both URLs are present and shaped like pooler URLs, since neither depends on a
    // migration having run.
    const run = step("preflight").run ?? "";
    expect(run).not.toContain(`SUPABASE_POOLER_URL must log in as ${APP_ROLE}`);
    // And the migration credential must not be narrowed to it: applying DDL needs rights the
    // app's role deliberately lacks, which is why ADR 0014 keeps the two apart.
    expect(run).toContain(
      "MIGRATION_DATABASE_URL must stay the privileged connection",
    );
    // Before anything that writes to production, which the step order above already fixes.
    expect(indexOf("preflight")).toBeLessThan(indexOf("environment"));
  });

  it("verifies the app's role only after migrations have applied, and before the deploy ships", () => {
    // Ticket #203: the deadlock was the preflight demanding a role that migration 0012 creates,
    // before that migration had run. This check runs after `migrate` instead, so a first
    // bootstrap's migration gets to run, and still fails before `deploy` so a wrong role is
    // never shippable. Built from the constant the app reads, so renaming the role without
    // revisiting this file fails here.
    const run = step("verify_app_role").run ?? "";
    expect(run).toContain(`${APP_ROLE}:*|${APP_ROLE}.*|${APP_ROLE}@*`);
    expect(run).toContain(`SUPABASE_POOLER_URL must log in as ${APP_ROLE}`);
    // The reader needs to know which half of the deploy already happened.
    expect(run).toContain("Migrations have already been applied");
    // A parameter sent to Postgres at login can replace the user the check above just read.
    expect(run).toContain(
      "SUPABASE_POOLER_URL may carry no query parameter but sslmode",
    );
    expect(indexOf("migrate")).toBeLessThan(indexOf("verify_app_role"));
    expect(indexOf("verify_app_role")).toBeLessThan(indexOf("deploy"));
  });

  it("migrates with the migration credential and never applies the test shim", () => {
    const migrate = step("migrate");
    expect(migrate.run ?? "").toContain("npm run db:migrate");
    expect(migrate.env).toEqual({
      DATABASE_URL: "${{ secrets.MIGRATION_DATABASE_URL }}",
    });
    for (const s of job.steps) {
      expect(s.run ?? "").not.toContain("supabase-shim");
    }
  });

  it("bounds the migrate step with a shell timeout well under the job's own timeout-minutes", () => {
    // Ticket #489: the migration step hung past this field's own 30-minute limit, so GitHub
    // force-stopped the runner rather than failing the step, which skipped the failure report.
    // `timeout --kill-after=<grace>s <minutes>m` has to both appear and leave enough headroom
    // that a fast failure, not another force-stop, is what ends a hang.
    const migrate = step("migrate");
    const match =
      /timeout --kill-after=(\d+)s (\d+)m\s+npm run db:migrate/.exec(
        migrate.run ?? "",
      );
    expect(match).not.toBeNull();
    const [, killAfterSeconds, timeoutMinutes] = match!;
    const shellTimeoutMinutes =
      Number(timeoutMinutes) + Number(killAfterSeconds) / 60;
    expect(shellTimeoutMinutes).toBeGreaterThan(0);
    expect(shellTimeoutMinutes).toBeLessThan(job["timeout-minutes"]);

    // Both ways `timeout` can report it killed the command: 124 if the command heeded the
    // first signal, 137 if it took `--kill-after`'s SIGKILL instead. Either way the step must
    // still fail (non-zero exit), which is what lets `report`'s `failure() || cancelled()`
    // see it, rather than the job having to be cancelled by its own 30-minute timeout.
    expect(migrate.run ?? "").toContain("-eq 124");
    expect(migrate.run ?? "").toContain("-eq 137");
    expect(migrate.run ?? "").toContain("exit 1");
  });

  it("actually runs the migrate step's script, rather than only matching its source text", () => {
    // A prior version read `status=$?` from inside `if ! timeout ...; then`, which bash resets
    // to 0 (the negated condition succeeded) before the exit-124/137 check ever sees the real
    // code. The regex assertions above matched that text just as well as the fix, so this runs
    // the step's actual `run:` script in bash, with a `timeout` shell function standing in for
    // the real command, and checks the annotation and exit code it actually produces.
    const run = step("migrate").run ?? "";

    const execute = (fakeTimeoutExitCode: number) => {
      const script = `timeout() { return ${fakeTimeoutExitCode}; }\n${run}`;
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" });
      return { exitCode: result.status, output: result.stdout + result.stderr };
    };

    for (const timedOutCode of [124, 137]) {
      const { exitCode, output } = execute(timedOutCode);
      expect(exitCode).toBe(1);
      expect(output).toContain(
        "::error::Apply pending migrations timed out after 10 minutes",
      );
    }

    const otherFailure = execute(1);
    expect(otherFailure.exitCode).toBe(1);
    expect(otherFailure.output).not.toContain("::error::");

    const success = execute(0);
    expect(success.exitCode).toBe(0);
    expect(success.output).not.toContain("::error::");
  });

  it("sets exactly the three variables the running app reads", () => {
    const environment = step("environment");
    const { VERCEL_TOKEN, ...app } = environment.env ?? {};
    expect(VERCEL_TOKEN).toBe("${{ secrets.VERCEL_TOKEN }}");
    expect(app).toEqual({
      NEXT_PUBLIC_SUPABASE_URL: "${{ secrets.NEXT_PUBLIC_SUPABASE_URL }}",
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:
        "${{ secrets.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY }}",
      // The pooler, as the script does: Vercel's functions have no IPv6.
      DATABASE_URL: "${{ secrets.SUPABASE_POOLER_URL }}",
    });

    const set = [
      ...(environment.run ?? "").matchAll(/^\s*set_var (\w+) /gm),
    ].map((match) => match[1]);
    expect(set).toEqual([
      "NEXT_PUBLIC_SUPABASE_URL",
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      "DATABASE_URL",
    ]);
  });

  it("fails before setting anything if Vercel holds a credential the app does not read", () => {
    const run = step("environment").run ?? "";
    const listed = run.indexOf(
      "listed=$(./node_modules/.bin/vercel env ls production 2>&1)",
    );
    const forbidden = run.indexOf(FORBIDDEN_IN_VERCEL);
    expect(listed).toBeGreaterThanOrEqual(0);
    expect(forbidden).toBeGreaterThan(listed);
    expect(forbidden).toBeLessThan(
      run.indexOf("set_var NEXT_PUBLIC_SUPABASE_URL"),
    );
    // Names only: the listing is searched and never echoed.
    expect(run).not.toMatch(/echo[^\n]*\$listed/);
  });

  it("names no secret beyond the ones ADR 0014 lets the production environment hold", () => {
    // CLAUDE.md and ADR 0013 allow one database credential in Actions, ingest's; ADR 0014 widens
    // that by exactly the two below. Anything more needs another ADR, not an edit here alone.
    const named = new Set(
      [
        ...read("../.github/workflows/deploy.yml").matchAll(/secrets\.(\w+)/g),
      ].map((match) => match[1]),
    );
    expect([...named].sort()).toEqual(
      [
        "MIGRATION_DATABASE_URL",
        "SUPABASE_POOLER_URL",
        "NEXT_PUBLIC_SUPABASE_URL",
        "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
        "VERCEL_TOKEN",
        "ROLODECK_SMOKE_EMAIL",
        "ROLODECK_SMOKE_PASSWORD",
      ].sort(),
    );
  });

  it("never gives any step the secret key, which the running app does not read", () => {
    for (const s of job.steps) {
      expect(JSON.stringify(s.env ?? {})).not.toContain("SUPABASE_SECRET_KEY");
      expect(JSON.stringify(s.env ?? {})).not.toContain("SUPABASE_DB_URL");
      // Named only where the environment step refuses to find it in Vercel.
      const run = (s.run ?? "").replace(FORBIDDEN_IN_VERCEL, "");
      expect(run).not.toContain("SUPABASE_SECRET_KEY");
      expect(run).not.toContain("SUPABASE_DB_URL");
    }
  });

  it("smoke tests the production URL the smoke test itself defaults to", () => {
    expect(job.env?.PRODUCTION_URL).toBe(DEFAULT_BASE_URL);
    expect(step("smoke").run).toBe('npm run smoke -- "$PRODUCTION_URL"');
  });

  it("closes the deploy alarm right after the smoke test and before the failure report", () => {
    expect(indexOf("close_alarm")).toBe(indexOf("smoke") + 1);
    expect(job.steps.at(-1)!.id).toBe("report");
  });

  it("gives close_alarm only the token, no `if:`, and no continue-on-error", () => {
    const close = step("close_alarm");
    expect(close.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    expect(close.if).toBeUndefined();
    expect(close["continue-on-error"]).toBeUndefined();
  });

  it("names the alarm title prefix once, and both the report and close_alarm steps read it", () => {
    const occurrences = [
      ...read("../.github/workflows/deploy.yml").matchAll(
        /Deploy to production failed/g,
      ),
    ];
    expect(occurrences).toHaveLength(1);
    expect(job.env?.DEPLOY_ALARM_TITLE_PREFIX).toBe(
      "Deploy to production failed",
    );

    expect(step("report").run ?? "").toContain("$DEPLOY_ALARM_TITLE_PREFIX");
    expect(step("close_alarm").run ?? "").toContain(
      "$DEPLOY_ALARM_TITLE_PREFIX",
    );
  });

  it("closes every matching alarm as completed, and never opens a new one", () => {
    const run = step("close_alarm").run ?? "";
    expect(run).toContain("gh issue close");
    expect(run).toContain("--reason completed");
    expect(run).not.toContain("gh issue create");
  });
});

describe("VERCEL_TOKEN may now also be named by production-runtime-errors.yml", () => {
  // Ticket #422's amendment to ADR 0014: that token can also deploy and change Vercel's own
  // environment variables, so a second workflow holding it needs this checked directly rather
  // than trusted. MIGRATION_DATABASE_URL and SUPABASE_POOLER_URL are not part of that widening
  // and stay exclusive to this file; scripts/production-smoke-workflow.test.ts asserts that.
  const WORKFLOW_DIRECTORY = fileURLToPath(
    new URL("../.github/workflows/", import.meta.url),
  );
  const files = readdirSync(WORKFLOW_DIRECTORY).filter((name) =>
    /\.ya?ml$/.test(name),
  );
  const readWorkflow = (name: string): string =>
    readFileSync(`${WORKFLOW_DIRECTORY}${name}`, "utf8");

  it("is named only in deploy.yml and production-runtime-errors.yml", () => {
    const holders = files.filter((name) =>
      readWorkflow(name).includes("secrets.VERCEL_TOKEN"),
    );
    expect(holders.sort()).toEqual(
      ["deploy.yml", "production-runtime-errors.yml"].sort(),
    );
  });

  it("does not let production-runtime-errors.yml name either database credential", () => {
    const text = readWorkflow("production-runtime-errors.yml");
    expect(text).not.toContain("secrets.MIGRATION_DATABASE_URL");
    expect(text).not.toContain("secrets.SUPABASE_POOLER_URL");
  });
});

describe("vercel.json", () => {
  it("stops Vercel's Git integration deploying on push, even if it is reconnected", () => {
    const config = z
      .object({ git: z.object({ deploymentEnabled: z.literal(false) }) })
      .safeParse(JSON.parse(read("../vercel.json")));
    expect(config.success).toBe(true);
  });
});
