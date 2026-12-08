import { eq, sql } from "drizzle-orm";

import {
  MIGRATION_LOCK_TIMEOUT,
  MIGRATION_STATEMENT_TIMEOUT,
} from "./bounded-timeouts";
import { nameKeyOfText } from "../lib/ingest/luma-event-hosts";
import {
  plainVisibleText,
  plainVisibleTextKeepingInvisibleCharacters,
} from "../lib/ingest/plain-visible-text";
import type { Database } from "./connection";
import type { Founder } from "./profile-input";
import {
  jobPostings,
  newsArticles,
  newsItems,
  oneTimeBackfills,
  profiles,
} from "./schema";

/**
 * The first statement of every backfill transaction below (Ticket #489), so a row lock held by
 * a concurrent write — the app, or an ingest run — makes the backfill fail with Postgres's own
 * lock-timeout error instead of hanging, and a statement that is simply slow for some other
 * reason still gives up eventually. `SET LOCAL`, not a startup parameter on the connection URL:
 * this is the fallback that still works even if whatever sits in front of Postgres does not
 * forward an unrecognised one — see `db/bounded-timeouts.ts`, which
 * `scripts/backfill-plain-visible-text.ts` also uses for the connection itself. The values are
 * fixed string literals this module owns, not external input, so inlining them with `sql.raw`
 * rather than binding them as query parameters — which `SET` does not accept — is safe.
 */
const SET_LOCK_TIMEOUT = sql.raw(
  `SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`,
);
const SET_STATEMENT_TIMEOUT = sql.raw(
  `SET LOCAL statement_timeout = '${MIGRATION_STATEMENT_TIMEOUT}'`,
);

async function setBoundedTimeouts(tx: Database): Promise<void> {
  await tx.execute(SET_LOCK_TIMEOUT);
  await tx.execute(SET_STATEMENT_TIMEOUT);
}

/**
 * Migration `0025` (and, for the stricter sanitiser Ticket #469 hardened, migration `0026`
 * under a second marker — see `BACKFILL_NAME_V2` below): a backfill, meant to run exactly once
 * per marker, of every already-stored field this Ticket's choke points now sanitise going
 * forward — `profiles.description`, `news_articles.title`, `news_articles.description`,
 * `news_items.title` and `news_items.description` — through the same `plainVisibleText` the
 * write paths run. See Ticket #453.
 *
 * This is a `.ts` module rather than a numbered `.sql` file under `db/migrations/`, which is
 * where every other migration in this repo lives, because every migration here is a plain SQL
 * file `drizzle-kit migrate` applies over a wire connection — there is no hook in that path for
 * running TypeScript, and reimplementing `plainVisibleText`'s hidden-node judgement in `plpgsql`
 * is exactly what the Ticket asks this not to do. `scripts/backfill-plain-visible-text.ts` is
 * `db:migrate`'s own next step (see `package.json`), run immediately after `drizzle-kit migrate`
 * against the very same connection — `MIGRATION_DATABASE_URL` in `deploy.yml`'s `migrate` step —
 * and the scratch Postgres `ci.yml`'s `migrate` job already stands up for free, where an empty
 * database makes every count below zero.
 *
 * `db:migrate` runs that script on every deploy, forever, not only the one after a Ticket that
 * hardens `plainVisibleText` merges — so `backfillPlainVisibleText` below, exported for its own
 * tests, is not what the script calls. It calls `backfillPlainVisibleTextOnce`, which checks
 * the `one_time_backfills` marker table migration `0025_plain_visible_text_backfill_once`
 * creates (see `db/schema.ts`'s `oneTimeBackfills`) and does the real scan-and-rewrite below
 * only when the marker it is given is absent, so a deploy after the first one to use a given
 * marker is a single primary-key lookup rather than a rescan of every Company Profile, News
 * Article and News Item. A later Ticket that hardens the sanitiser again re-runs this under a
 * new marker name of its own, per the module comment on `BACKFILL_NAME_V2`, rather than this
 * module growing a marker per Ticket forever — each new marker retires the one before it as
 * `scripts/backfill-plain-visible-text.ts`'s own choice of marker, with the old marker rows left
 * in `one_time_backfills` as a harmless record of when each ran.
 *
 * A value already sanitised by an ingest run since the relevant Ticket landed is sanitised
 * again here to no effect: `plainVisibleText` is idempotent, so a second pass changes nothing
 * for a row an ingest run has already rewritten, and `backfillPlainVisibleText` itself is safe
 * to re-run — which is what lets a deploy that fails after the scan but before the marker is
 * written simply retry the whole thing on the next deploy, rather than needing its own recovery
 * path.
 */

export type BackfillReport = {
  readonly table: string;
  readonly column: string;
  /** Rows whose sanitised value differed from what was stored, and so were updated. */
  readonly changed: number;
  /** Rows already sanitised, or with nothing to sanitise, left untouched. */
  readonly unchanged: number;
  /**
   * `NOT NULL` rows whose sanitised value would have been empty. Left exactly as stored, per
   * the Ticket: no replacement copy is invented, and the migration does not fail for it. Always
   * zero for a nullable column, which stores an empty sanitised value as `null` instead.
   */
  readonly leftNotNullEmpty: number;
  /**
   * Of `changed`, the rows that changed only because `plainVisibleText` now strips an invisible
   * character — that is, `plainVisibleTextKeepingInvisibleCharacters` on the same stored value
   * is identical to the stored value, so no hidden element, class or style is why this row
   * moved. Lets Ticket #469's re-run report how much of its effect is the new invisible-
   * character handling specifically, without ever printing a row's own text.
   */
  readonly changedForInvisibleCharactersOnly: number;
  /**
   * `profiles.name` only, per Ticket #481: rows whose sanitised name would collide with another
   * row's under `profiles_source_name_key_idx` (`(source, name_key)`), left exactly as stored
   * rather than written and failing the whole backfill on the unique index. Always zero for
   * every other column, which carries no such key.
   */
  readonly collided: number;
};

/** A `NOT NULL` text column: a row that would sanitise to empty is left alone and counted. */
async function backfillRequiredColumn<Row extends { readonly id: string }>(
  db: Database,
  {
    table,
    column,
    rows,
    update,
  }: {
    readonly table: string;
    readonly column: string;
    readonly rows: readonly (Row & { readonly value: string })[];
    readonly update: (
      tx: Database,
      id: string,
      value: string,
    ) => Promise<unknown>;
  },
): Promise<BackfillReport> {
  let changed = 0;
  let unchanged = 0;
  let leftNotNullEmpty = 0;
  let changedForInvisibleCharactersOnly = 0;

  await db.transaction(async (tx) => {
    await setBoundedTimeouts(tx);

    for (const row of rows) {
      const sanitised = plainVisibleText(row.value);

      if (sanitised === row.value) {
        unchanged += 1;
      } else if (sanitised === "") {
        leftNotNullEmpty += 1;
      } else {
        await update(tx, row.id, sanitised);
        changed += 1;
        if (changedOnlyForInvisibleCharacters(row.value)) {
          changedForInvisibleCharactersOnly += 1;
        }
      }
    }
  });

  return {
    table,
    column,
    changed,
    unchanged,
    leftNotNullEmpty,
    changedForInvisibleCharactersOnly,
    collided: 0,
  };
}

/** A nullable text column: a row that sanitises to empty is stored `null`, never rejected. */
async function backfillNullableColumn<Row extends { readonly id: string }>(
  db: Database,
  {
    table,
    column,
    rows,
    update,
  }: {
    readonly table: string;
    readonly column: string;
    readonly rows: readonly (Row & { readonly value: string | null })[];
    readonly update: (
      tx: Database,
      id: string,
      value: string | null,
    ) => Promise<unknown>;
  },
): Promise<BackfillReport> {
  let changed = 0;
  let unchanged = 0;
  let changedForInvisibleCharactersOnly = 0;

  await db.transaction(async (tx) => {
    await setBoundedTimeouts(tx);

    for (const row of rows) {
      if (row.value === null) {
        unchanged += 1;
        continue;
      }

      const sanitised = plainVisibleText(row.value);
      const next = sanitised === "" ? null : sanitised;

      if (next === row.value) {
        unchanged += 1;
      } else {
        await update(tx, row.id, next);
        changed += 1;
        if (changedOnlyForInvisibleCharacters(row.value)) {
          changedForInvisibleCharactersOnly += 1;
        }
      }
    }
  });

  return {
    table,
    column,
    changed,
    unchanged,
    leftNotNullEmpty: 0,
    changedForInvisibleCharactersOnly,
    collided: 0,
  };
}

/**
 * Whether a stored value's only reason for changing is the invisible-character strip, rather
 * than a hidden element, class or style `plainVisibleText` already caught before Ticket #469 —
 * true when sanitising with the invisible-character strip skipped reproduces the stored value
 * exactly, since that means nothing else about the sanitiser's judgement of this row changed.
 */
function changedOnlyForInvisibleCharacters(original: string): boolean {
  return plainVisibleTextKeepingInvisibleCharacters(original) === original;
}

async function backfillProfilesDescription(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: profiles.id, value: profiles.description })
    .from(profiles);

  return backfillRequiredColumn(db, {
    table: "profiles",
    column: "description",
    rows,
    update: (tx, id, value) =>
      tx
        .update(profiles)
        .set({ description: value })
        .where(eq(profiles.id, id)),
  });
}

async function backfillNewsArticlesTitle(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsArticles.id, value: newsArticles.title })
    .from(newsArticles);

  return backfillRequiredColumn(db, {
    table: "news_articles",
    column: "title",
    rows,
    update: (tx, id, value) =>
      tx
        .update(newsArticles)
        .set({ title: value })
        .where(eq(newsArticles.id, id)),
  });
}

async function backfillNewsArticlesDescription(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsArticles.id, value: newsArticles.description })
    .from(newsArticles);

  return backfillNullableColumn(db, {
    table: "news_articles",
    column: "description",
    rows,
    update: (tx, id, value) =>
      tx
        .update(newsArticles)
        .set({ description: value })
        .where(eq(newsArticles.id, id)),
  });
}

async function backfillNewsItemsTitle(db: Database): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsItems.id, value: newsItems.title })
    .from(newsItems);

  return backfillRequiredColumn(db, {
    table: "news_items",
    column: "title",
    rows,
    update: (tx, id, value) =>
      tx.update(newsItems).set({ title: value }).where(eq(newsItems.id, id)),
  });
}

async function backfillNewsItemsDescription(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: newsItems.id, value: newsItems.description })
    .from(newsItems);

  return backfillNullableColumn(db, {
    table: "news_items",
    column: "description",
    rows,
    update: (tx, id, value) =>
      tx
        .update(newsItems)
        .set({ description: value })
        .where(eq(newsItems.id, id)),
  });
}

/**
 * `profiles.name`, per Ticket #481. Unlike every other required column above, a sanitised name
 * can collide: `name_key` is generated from the raw name and does not itself strip hidden
 * markup or invisible characters, so a name whose sanitised form differs from what was stored
 * very often also has a different `name_key` — and that key may already belong to another row
 * under the same Source, or to another row this same run is about to sanitise to the identical
 * key. `profiles_source_name_key_idx` would refuse either as a hard failure of the whole
 * backfill; this leaves such a row's name exactly as stored and counts it as a collision
 * instead, the same "never invent a replacement, never fail the batch for one row" rule
 * `leftNotNullEmpty` already keeps for a name that would sanitise to nothing at all.
 */
async function backfillProfilesName(db: Database): Promise<BackfillReport> {
  const rows = await db
    .select({
      id: profiles.id,
      value: profiles.name,
      nameKey: profiles.nameKey,
      source: profiles.source,
    })
    .from(profiles);

  let changed = 0;
  let unchanged = 0;
  let leftNotNullEmpty = 0;
  let collided = 0;
  let changedForInvisibleCharactersOnly = 0;

  // Every `(source, name_key)` the Catalogue already holds, kept up to date as rows below are
  // sanitised — so a collision between two rows this very run sanitises to the same key is
  // caught too, not only one against a row the run leaves untouched.
  const keysInUse = new Set(
    rows.map(
      (row) => `${row.source}\u0000${row.nameKey ?? nameKeyOfText(row.value)}`,
    ),
  );

  await db.transaction(async (tx) => {
    await setBoundedTimeouts(tx);

    for (const row of rows) {
      const sanitised = plainVisibleText(row.value);

      if (sanitised === row.value) {
        unchanged += 1;
        continue;
      }

      if (sanitised === "") {
        leftNotNullEmpty += 1;
        continue;
      }

      const ownKey = row.nameKey ?? nameKeyOfText(row.value);
      const newKey = nameKeyOfText(sanitised);
      const newKeyEntry = `${row.source}\u0000${newKey}`;

      if (newKey !== ownKey && keysInUse.has(newKeyEntry)) {
        collided += 1;
        continue;
      }

      await tx
        .update(profiles)
        .set({ name: sanitised })
        .where(eq(profiles.id, row.id));
      changed += 1;

      keysInUse.delete(`${row.source}\u0000${ownKey}`);
      keysInUse.add(newKeyEntry);

      if (changedOnlyForInvisibleCharacters(row.value)) {
        changedForInvisibleCharactersOnly += 1;
      }
    }
  });

  return {
    table: "profiles",
    column: "name",
    changed,
    unchanged,
    leftNotNullEmpty,
    changedForInvisibleCharactersOnly,
    collided,
  };
}

/**
 * One founder, with `name`, `role` and `bio` sanitised by `sanitise` — `plainVisibleText` for
 * the real pass, `plainVisibleTextKeepingInvisibleCharacters` for the "would this row have
 * changed anyway, even without the invisible-character strip" check `backfillProfilesFounders`
 * runs afterwards. `name` is required on a `Founder`, so — the same rule `backfillProfilesName`
 * keeps for the company's own name — a founder whose sanitised name would be empty keeps its
 * stored name rather than being left blank; `leftEmpty` says that happened, so the caller can
 * count it without inventing a replacement. `role` and `bio` are optional, so sanitising either
 * to empty drops it, matching `sanitizeFounders` in `db/ingest.ts`.
 */
function sanitiseFoundersFor(
  founders: readonly Founder[],
  sanitise: (text: string) => string,
): { readonly founders: Founder[]; readonly leftEmpty: boolean } {
  let leftEmpty = false;

  const sanitised = founders.map((founder) => {
    const sanitisedName = sanitise(founder.name);
    if (sanitisedName === "") {
      leftEmpty = true;
    }

    const role =
      founder.role === undefined ? undefined : sanitise(founder.role);
    const bio = founder.bio === undefined ? undefined : sanitise(founder.bio);

    return {
      ...founder,
      name: sanitisedName === "" ? founder.name : sanitisedName,
      role: role === "" ? undefined : role,
      bio: bio === "" ? undefined : bio,
    };
  });

  return { founders: sanitised, leftEmpty };
}

/**
 * `profiles.founders`, per Ticket #481: each stated founder's `name`, `role` and `bio`,
 * sanitised the way `sanitizeFounders` in `db/ingest.ts` sanitises them going forward. One jsonb
 * column rather than a child table, so this reads and rewrites the whole array per row — there
 * is no column-level "this one founder changed" to update in isolation.
 */
async function backfillProfilesFounders(db: Database): Promise<BackfillReport> {
  const rows = await db
    .select({ id: profiles.id, value: profiles.founders })
    .from(profiles);

  let changed = 0;
  let unchanged = 0;
  let leftNotNullEmpty = 0;
  let changedForInvisibleCharactersOnly = 0;

  await db.transaction(async (tx) => {
    await setBoundedTimeouts(tx);

    for (const row of rows) {
      if (row.value === null) {
        unchanged += 1;
        continue;
      }

      const { founders: sanitised, leftEmpty } = sanitiseFoundersFor(
        row.value,
        plainVisibleText,
      );

      if (JSON.stringify(sanitised) === JSON.stringify(row.value)) {
        unchanged += 1;
        continue;
      }

      await tx
        .update(profiles)
        .set({ founders: sanitised })
        .where(eq(profiles.id, row.id));
      changed += 1;

      if (leftEmpty) {
        leftNotNullEmpty += 1;
      }

      const { founders: keepingInvisible } = sanitiseFoundersFor(
        row.value,
        plainVisibleTextKeepingInvisibleCharacters,
      );
      if (JSON.stringify(keepingInvisible) === JSON.stringify(row.value)) {
        changedForInvisibleCharactersOnly += 1;
      }
    }
  });

  return {
    table: "profiles",
    column: "founders",
    changed,
    unchanged,
    leftNotNullEmpty,
    changedForInvisibleCharactersOnly,
    collided: 0,
  };
}

async function backfillJobPostingsTitle(db: Database): Promise<BackfillReport> {
  const rows = await db
    .select({ id: jobPostings.id, value: jobPostings.title })
    .from(jobPostings);

  return backfillRequiredColumn(db, {
    table: "job_postings",
    column: "title",
    rows,
    update: (tx, id, value) =>
      tx
        .update(jobPostings)
        .set({ title: value })
        .where(eq(jobPostings.id, id)),
  });
}

async function backfillJobPostingsLocation(
  db: Database,
): Promise<BackfillReport> {
  const rows = await db
    .select({ id: jobPostings.id, value: jobPostings.location })
    .from(jobPostings);

  return backfillNullableColumn(db, {
    table: "job_postings",
    column: "location",
    rows,
    update: (tx, id, value) =>
      tx
        .update(jobPostings)
        .set({ location: value })
        .where(eq(jobPostings.id, id)),
  });
}

/**
 * Runs every column's backfill, in the order the Ticket lists them. Each column is its own
 * transaction, so a failure partway through leaves the columns before it rewritten and the rest
 * untouched — safe to simply re-run, per the module comment. Ticket #481 adds `profiles.name`,
 * `profiles.founders`, `job_postings.title` and `job_postings.location` after the columns
 * Tickets #453 and #469 already covered.
 *
 * `onColumnComplete`, if given, is called with each column's report as soon as that column's
 * transaction has committed (Ticket #489) — so a deploy log shows which columns already
 * finished before the one that hangs or fails, rather than only a single summary line printed
 * at the very end that a hang never reaches.
 */
export async function backfillPlainVisibleText(
  db: Database,
  onColumnComplete?: (report: BackfillReport) => void,
): Promise<readonly BackfillReport[]> {
  const columns = [
    backfillProfilesDescription,
    backfillProfilesName,
    backfillProfilesFounders,
    backfillNewsArticlesTitle,
    backfillNewsArticlesDescription,
    backfillNewsItemsTitle,
    backfillNewsItemsDescription,
    backfillJobPostingsTitle,
    backfillJobPostingsLocation,
  ];

  const reports: BackfillReport[] = [];
  for (const backfillColumn of columns) {
    const report = await backfillColumn(db);
    reports.push(report);
    onColumnComplete?.(report);
  }
  return reports;
}

/**
 * The marker row's name in `one_time_backfills` from migration `0025`, the first time this
 * backfill ran, over Ticket #453's sanitiser. Kept only so tests can simulate a database that
 * has that marker but not `PLAIN_VISIBLE_TEXT_BACKFILL_V2` — the exact state production is in
 * after this Ticket's migration `0026` deploys but before the hardened backfill below has had
 * its own first run.
 */
export const PLAIN_VISIBLE_TEXT_BACKFILL_V1 = "plain-visible-text";

/**
 * The marker row's name this Ticket (#469) backfills under. A new name rather than reusing
 * `PLAIN_VISIBLE_TEXT_BACKFILL_V1` is what makes the re-run happen at all: production already
 * carries that marker from the first backfill, and `backfillPlainVisibleTextOnce` below treats
 * a marker's presence as "never rescan" regardless of whether the sanitiser it last ran under
 * has since been hardened.
 */
export const PLAIN_VISIBLE_TEXT_BACKFILL_V2 = "plain-visible-text-v2";

/**
 * The marker row's name this Ticket (#481) backfills under, for the same reason
 * `PLAIN_VISIBLE_TEXT_BACKFILL_V2` was: a production database already carries that marker from
 * Ticket #469's run, which covered none of `profiles.name`, `profiles.founders`,
 * `job_postings.title` or `job_postings.location` — those four need a rescan under a marker
 * production has never written.
 */
export const PLAIN_VISIBLE_TEXT_BACKFILL_V3 = "plain-visible-text-v3";

/** Whether `backfillPlainVisibleTextOnce` has already completed, under this marker, before. */
export async function plainVisibleTextBackfillHasRun(
  db: Database,
  markerName: string = PLAIN_VISIBLE_TEXT_BACKFILL_V3,
): Promise<boolean> {
  const [row] = await db
    .select({ name: oneTimeBackfills.name })
    .from(oneTimeBackfills)
    .where(eq(oneTimeBackfills.name, markerName));

  return row !== undefined;
}

/**
 * What `scripts/backfill-plain-visible-text.ts` actually calls: `backfillPlainVisibleText`
 * above, unless the given marker row says it has already run, in which case this does nothing
 * and returns `null` rather than touching `profiles`, `news_articles` or `news_items` at all.
 * The marker is written only once that full backfill has returned without throwing, so a run
 * that fails midway leaves no marker and the next deploy retries the whole (idempotent)
 * backfill rather than skipping it half-done. Defaults to `PLAIN_VISIBLE_TEXT_BACKFILL_V3`, the
 * marker this Ticket's re-run uses, rather than to an earlier Ticket's marker, which a
 * production database has already written and would otherwise make this a permanent no-op.
 *
 * `onColumnComplete` is passed straight through to `backfillPlainVisibleText`; see there.
 */
export async function backfillPlainVisibleTextOnce(
  db: Database,
  markerName: string = PLAIN_VISIBLE_TEXT_BACKFILL_V3,
  onColumnComplete?: (report: BackfillReport) => void,
): Promise<readonly BackfillReport[] | null> {
  if (await plainVisibleTextBackfillHasRun(db, markerName)) {
    return null;
  }

  const reports = await backfillPlainVisibleText(db, onColumnComplete);
  await db.insert(oneTimeBackfills).values({ name: markerName });
  return reports;
}

/**
 * What the backfill did, one line per column, counts only: per CLAUDE.md and the Ticket, this
 * must never print a live Catalogue row's actual text.
 */
export function summariseBackfill(reports: readonly BackfillReport[]): string {
  return reports
    .map(
      (report) =>
        `${report.table}.${report.column}: changed ${report.changed} ` +
        `(${report.changedForInvisibleCharactersOnly} for invisible characters only), ` +
        `unchanged ${report.unchanged}, left NOT NULL and empty ${report.leftNotNullEmpty}, ` +
        `collided ${report.collided}`,
    )
    .join("\n");
}
